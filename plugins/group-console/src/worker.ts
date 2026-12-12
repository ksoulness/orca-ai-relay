// The plugin's own worker. It owns the group turns, runs one asynchronous job per
// member and persists everything in orca.storage, so a panel reload or a worker
// restart loses nothing.
//
// What it deliberately never does: no agent launch, no automation, no chat per
// tick, no terminal. The only process it touches is the single fixed bridge child
// it started itself, and the only browser access is that bridge's closed verb set
// (probe / read / submit / stop) over JSON lines.
import type { OrcaWorkerApi } from 'orca/worker'
import type {
  BridgeProbeView,
  ClearOutcome,
  GroupStateView,
  LinkageView,
  MemberStatusView,
  RetryOutcome,
  SendOutcome,
  SupplementOutcome,
  TransportDiagView
} from './protocol'
import { ProcessBridge, type Bridge, type BridgeSettings, type MemberTarget } from './core/bridge'
import { assessTurn, locateOwnTurn, normalize, questionFingerprint } from './core/completion'
import { describeErrorCode, runMemberJob, type JobPatch } from './core/job'
import type { Anchor, GroupTurn, MemberResult } from './core/model'
import { createProcessPort } from './core/process'
import { memberReadiness } from './core/readiness'
import { anchorOf, dispatchGate, reconcileDeliveredTurn } from './core/reconcile'
import { recoverInterrupted } from './core/recover'
import {
  DEDUPE_WINDOW_MS,
  TURN_KEY,
  createTurn,
  dropTurns,
  findDuplicate,
  loadTurns,
  patchMember,
  pruneTurns,
  isLive,
  toTurnView,
  toTurnViews
} from './core/store'
import {
  DEFAULT_ROSTER,
  MEMBERS,
  MEMBER_HOSTS,
  MEMBER_LABELS,
  MEMBER_PREFIX,
  messageKey,
  parseOperatorInput,
  tokenOf,
  type MemberId
} from './core/targets'

const KEY_SEQ = 'group.seq.v1'
const KEY_PROBE = 'group.probe.v1'
const KEY_ROSTER = 'group.roster.v1'

// No ids in the source: the workspace that holds the member tabs and the relay bot
// are the operator's own values, set in this plugin's settings, and the exact tab
// bindings live only in bridge/members.local.json (never published). A default here
// would be somebody else's id, so an unset value fails closed instead.
const DEFAULT_RELAY_WORKSPACE = ''
const DEFAULT_RELAY_BOT = ''

/**
 * Routes that cannot attribute an answer to one question yet. Hark's page exposes
 * no stable speaker marker, so no answer could be proven ours; the route stays
 * gated rather than guessing, and the panel says why.
 */
const GATED_MEMBERS: Partial<Record<MemberId, string>> = {}

const DEFAULT_POLL_MS = 4000
const DEFAULT_DEADLINE_MS = 180_000
const DEFAULT_SETTLE_READS = 2
const DEFAULT_REPLY_TIMEOUT_MS = 20_000

/**
 * Rows whose delivery the write segment could not prove. Only these are re-read by
 * `group.reconcile`, and only on the newest turn: `send_not_accepted` means the
 * composer never changed (nothing was sent), so it is not a candidate.
 *
 * A row this very pass recovered (`reconciled_same_turn`) stays re-checkable: that
 * verdict is derived from page facts, so re-deriving it can also withdraw it.
 */
const RE_CHECKABLE = new Set([
  'send_unverified_no_turn',
  'delivery_unconfirmed',
  'deadline_exceeded',
  'answer_still_generating',
  'delivered_no_answer',
  'reconciled_same_turn',
  'attribution_ambiguous'
])

/**
 * Rows that provably never reached the page: the dispatch was refused before
 * anything was typed. Only these may be re-sent, and only once.
 */
const PRE_WRITE_REFUSALS = new Set(['prior_turn_unanswered', 'page_busy'])

/** Delivered, but this turn has no answer of its own (so a supplement may help). */
const DELIVERED_UNANSWERED = new Set(['delivered_no_answer', 'answer_still_generating'])

/**
 * Our own most recent earlier question to one member whose row never completed, if
 * any. Used only to explain a recorded answer's attribution (never to gate a send).
 */
function previousUnfinishedQuestion(
  turns: readonly GroupTurn[],
  member: MemberId,
  excludeTurnId: string
): string | null {
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const turn = turns[i]
    if (turn.id === excludeTurnId) continue
    const row = turn.members.find((entry) => entry.member === member)
    if (!row) continue
    return row.state === 'complete' ? null : turn.body
  }
  return null
}

type HostCallLike = (method: string, params: Record<string, unknown>) => Promise<unknown>

type PluginSettings = {
  bridgeEnabled: boolean
  bridgeScript: string
  bridgePwsh: string
  bridgeOrcaCli: string
  liveWrites: boolean
  replyTimeoutMs: number
  relayWorkspaceId: string
  statusCollapsed: boolean
  relayBotId: string
  pollMs: number
  deadlineMs: number
  settleReads: number
}

/** The bridge a worker uses; tests stand their own in rather than a real child process. */
export const testing: { bridgeFactory: null | ((call: HostCallLike) => Bridge) } = {
  bridgeFactory: null
}

function placeholderSettings(): BridgeSettings {
  return {
    enabled: false,
    scriptPath: '',
    pwsh: 'pwsh',
    orcaCli: '',
    liveWrites: false,
    workspaceId: '',
    members: [],
    replyTimeoutMs: DEFAULT_REPLY_TIMEOUT_MS,
    readyTimeoutMs: 25_000
  }
}

function bridgeOf(): Bridge {
  const factory = testing.bridgeFactory
  if (factory) return factory(async () => ({}))
  return new ProcessBridge(createProcessPort(), placeholderSettings())
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  const call: HostCallLike = (method, params) =>
    orca.host.call(method as never, params as never) as Promise<unknown>
  const bridge = bridgeOf()
  activeBridge = bridge
  // One tab never has two operations at once: jobs for a member run one after another.
  const chains = new Map<MemberId, Promise<unknown>>()
  // Every change is read-modify-write against storage, one at a time, so two
  // members finishing at once cannot write over each other's result.
  let writeChain: Promise<unknown> = Promise.resolve()

  async function settingsNow(): Promise<PluginSettings> {
    const all = await orca.settings.get()
    const text = (key: string, fallback: string): string =>
      typeof all[key] === 'string' ? (all[key] as string) : fallback
    const flag = (key: string, fallback: boolean): boolean =>
      typeof all[key] === 'boolean' ? (all[key] as boolean) : fallback
    const num = (key: string, fallback: number): number =>
      typeof all[key] === 'number' && (all[key] as number) > 0 ? (all[key] as number) : fallback
    return {
      bridgeEnabled: flag('bridge.enabled', false),
      bridgeScript: text('bridge.script', ''),
      bridgePwsh: text('bridge.pwsh', 'pwsh'),
      bridgeOrcaCli: text('bridge.orcaCli', ''),
      liveWrites: flag('bridge.liveWrites', false),
      replyTimeoutMs: num('bridge.replyTimeoutMs', DEFAULT_REPLY_TIMEOUT_MS),
      relayWorkspaceId: text('relay.workspaceId', DEFAULT_RELAY_WORKSPACE),
      statusCollapsed: flag('ui.statusCollapsed', false),
      relayBotId: text('relay.botId', DEFAULT_RELAY_BOT),
      pollMs: num('wait.pollMs', DEFAULT_POLL_MS),
      deadlineMs: num('wait.deadlineMs', DEFAULT_DEADLINE_MS),
      settleReads: num('wait.settleReads', DEFAULT_SETTLE_READS)
    }
  }

  function targetOf(member: MemberId): MemberTarget {
    return {
      member,
      label: MEMBER_LABELS[member],
      urlPrefix: MEMBER_PREFIX[member],
      hosts: MEMBER_HOSTS[member]
    }
  }

  function bridgeSettingsFrom(settings: PluginSettings): BridgeSettings {
    return {
      enabled: settings.bridgeEnabled,
      scriptPath: settings.bridgeScript,
      pwsh: settings.bridgePwsh,
      orcaCli: settings.bridgeOrcaCli,
      liveWrites: settings.liveWrites,
      // The exact scope for every bridge request: the relay workspace the operator
      // configured. Empty means the bridge refuses instead of widening to all tabs.
      workspaceId: settings.relayWorkspaceId.trim(),
      members: MEMBERS.map(targetOf),
      replyTimeoutMs: settings.replyTimeoutMs,
      readyTimeoutMs: Math.max(25_000, settings.replyTimeoutMs)
    }
  }

  /** Fresh settings applied to the one bridge (its child process is reused). */
  function apply(settings: PluginSettings): Bridge {
    bridge.retarget(bridgeSettingsFrom(settings))
    return bridge
  }

  const turnsNow = (): Promise<GroupTurn[]> => loadTurns(orca.storage)

  async function persist(turns: GroupTurn[]): Promise<GroupTurn[]> {
    const kept = pruneTurns(turns)
    await orca.storage.set(TURN_KEY, kept as never)
    return kept
  }

  async function updateTurns(mutate: (current: GroupTurn[]) => GroupTurn[]): Promise<GroupTurn[]> {
    const run = writeChain.then(async () => persist(mutate(await turnsNow())))
    writeChain = run.catch(() => undefined)
    return run
  }

  async function rosterNow(): Promise<MemberId[]> {
    const value = await orca.storage.get(KEY_ROSTER)
    if (!Array.isArray(value)) return [...DEFAULT_ROSTER]
    const kept = MEMBERS.filter((member) => (value as unknown[]).includes(member))
    return kept
  }

  async function probeNow(): Promise<BridgeProbeView | null> {
    const value = await orca.storage.get(KEY_PROBE)
    return typeof value === 'object' && value !== null ? (value as unknown as BridgeProbeView) : null
  }

  function probeErrorOf(probe: BridgeProbeView | null): string | null {
    if (!probe || probe.ok) return null
    return probe.code ?? 'probe_failed'
  }

  /**
   * Readiness is the write gate plus the binding the last probe verified. Whether a
   * job is running belongs to that job's own card, so a finished turn can never
   * leave this list claiming a member is busy from a cached row.
   */
  function membersView(
    settings: PluginSettings,
    roster: readonly MemberId[],
    probe: BridgeProbeView | null
  ): MemberStatusView[] {
    const probeError = probeErrorOf(probe)
    return MEMBERS.map((member) => {
      const found = probe?.members?.find((row) => row.member === member)
      const rows: Omit<MemberStatusView, 'readiness'> = {
        member,
        label: MEMBER_LABELS[member],
        token: tokenOf(member),
        urlPrefix: MEMBER_PREFIX[member],
        hosts: MEMBER_HOSTS[member],
        selected: roster.includes(member),
        gated: GATED_MEMBERS[member] ?? null,
        bound: found?.bound ?? false,
        pageId: found?.pageId ?? null,
        url: found?.url ?? null,
        conversationKey: found?.conversationKey ?? null,
        conversationAnchor: found?.conversationAnchor ?? null,
        conversationAnchorKind: found?.conversationAnchorKind ?? null,
        detail: found?.detail ?? '尚未探测',
        draft: found?.draft ?? false,
        checkedAt: found?.checkedAt ?? null
      }
      return {
        ...rows,
        readiness: memberReadiness({
          gated: rows.gated,
          bridgeEnabled: settings.bridgeEnabled,
          scriptConfigured: settings.bridgeScript.trim() !== '',
          liveWrites: settings.liveWrites,
          probeError,
          bound: rows.bound,
          checkedAt: rows.checkedAt
        })
      }
    })
  }

  /**
   * The linkage the owner asked to see: which workspace holds the member tabs, and
   * which relay bot this console serves. The workspace is checked against Orca's own
   * list; a bot id cannot be queried through the plugin SDK, so it is shown as
   * configured-only instead of pretending it was verified.
   */
  async function linkageNow(settings: PluginSettings): Promise<LinkageView> {
    const view: LinkageView = {
      workspaceId: settings.relayWorkspaceId.trim() === '' ? null : settings.relayWorkspaceId.trim(),
      workspaceName: null,
      workspacePath: null,
      botId: settings.relayBotId.trim(),
      botVerified: false,
      note: ''
    }
    if (!view.workspaceId) {
      view.note = '未配置中转台工作区'
      return view
    }
    if (!orca.host.has('workspace.list')) {
      view.note = '宿主没有 workspace.list，无法核对工作区'
      return view
    }
    try {
      const listed = await call('workspace.list', { includeStatus: false })
      const rows = typeof listed === 'object' && listed !== null && Array.isArray((listed as { workspaces?: unknown[] }).workspaces)
        ? ((listed as { workspaces: Array<Record<string, unknown>> }).workspaces)
        : []
      const match = rows.find((row) => row.id === view.workspaceId)
      if (match) {
        view.workspaceName = typeof match.name === 'string' ? match.name : null
        view.workspacePath = typeof match.path === 'string' ? match.path : null
        view.note = '工作区已核对'
      } else {
        view.note = '工作区未在 Orca 列表里出现'
      }
    } catch (error) {
      view.note = `工作区核对失败：${error instanceof Error ? error.message : String(error)}`
    }
    return view
  }

  function buildState(
    settings: PluginSettings,
    roster: readonly MemberId[],
    turns: readonly GroupTurn[],
    probe: BridgeProbeView | null,
    linkage: LinkageView
  ): GroupStateView {
    const described = bridge.describe()
    return {
      turns: toTurnViews(turns),
      members: membersView(settings, roster, probe),
      roster: [...roster],
      statusCollapsed: settings.statusCollapsed,
      linkage,
      bridge: {
        enabled: settings.bridgeEnabled,
        scriptConfigured: settings.bridgeScript.trim() !== '',
        scriptPath: settings.bridgeScript,
        pwsh: settings.bridgePwsh,
        orcaCli: settings.bridgeOrcaCli,
        liveWrites: settings.liveWrites,
        transport: { running: described.running, pid: described.pid },
        lastProbe: probe
          ? { code: probe.code, message: probe.message, checkedAt: probe.checkedAt }
          : null
      },
      limits: {
        dedupeWindowMs: DEDUPE_WINDOW_MS,
        settleReads: settings.settleReads,
        memberDeadlineMs: settings.deadlineMs
      }
    }
  }

  async function stateNow(): Promise<GroupStateView> {
    const settings = await settingsNow()
    return buildState(
      settings,
      await rosterNow(),
      await turnsNow(),
      await probeNow(),
      await linkageNow(settings)
    )
  }

  async function publish(state: GroupStateView): Promise<void> {
    orca.panels.post('group.changed', { state })
  }

  async function publishCurrent(settings?: PluginSettings): Promise<GroupStateView> {
    const resolved = settings ?? (await settingsNow())
    const state = buildState(
      resolved,
      await rosterNow(),
      await turnsNow(),
      await probeNow(),
      await linkageNow(resolved)
    )
    await publish(state)
    return state
  }

  function enqueue(member: MemberId, task: () => Promise<void>): void {
    const previous = chains.get(member) ?? Promise.resolve()
    chains.set(
      member,
      previous.then(task).catch((error: unknown) => {
        orca.log(
          `群聊中控台 ${member} 任务失败：${error instanceof Error ? error.message : String(error)}`
        )
      })
    )
  }

  async function runJob(
    turnId: string,
    member: MemberId,
    body: string,
    settings: PluginSettings
  ): Promise<void> {
    const target = targetOf(member)
    const live = apply(settings)
    await runMemberJob({
      target,
      body,
      bridge: {
        read: (memberTarget, pageId) => live.read(memberTarget, pageId),
        submit: (memberTarget, pageId, text) => live.submit(memberTarget, pageId, text)
      },
      now: () => Date.now(),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      settleReads: settings.settleReads,
      pollMs: settings.pollMs,
      deadlineMs: settings.deadlineMs,
      patch: async (patch: JobPatch) => {
        const next = await updateTurns((current) => patchMember(current, turnId, member, patch))
        await publishCurrent(settings)
        void next
      }
    })
  }

  orca.panels.handle('group.state', async () => stateNow())

  orca.panels.handle('group.send', async (input): Promise<SendOutcome> => {
    const settings = await settingsNow()
    const roster = await rosterNow()
    const parsed = parseOperatorInput(input.text, roster)
    if (!parsed.ok) return { ok: false, code: parsed.code, message: parsed.message, turn: null }

    // A gated route is refused by name, before anything is written.
    const gated = parsed.targets.filter((member) => GATED_MEMBERS[member])
    if (gated.length > 0) {
      return {
        ok: false,
        code: 'member_route_gated',
        message: `${gated.map((member) => MEMBER_LABELS[member]).join('、')} 路由已门禁：${gated.map((member) => GATED_MEMBERS[member]).join('；')}，未发送。`,
        turn: null
      }
    }

    const now = Date.now()
    const key = messageKey(parsed.targets, parsed.body)
    const seqRaw = await orca.storage.get(KEY_SEQ)
    const seq = (typeof seqRaw === 'number' ? seqRaw : 0) + 1
    await orca.storage.set(KEY_SEQ, seq)
    const turn = createTurn({ seq, now, raw: parsed.raw, body: parsed.body, targets: parsed.targets })
    turn.members = turn.members.map((row) => ({ ...row, updatedAt: now }))

    let duplicate: GroupTurn | null = null
    const turns = await updateTurns((current) => {
      duplicate = findDuplicate(current, key, now)
      if (duplicate) return current
      return [...current, turn]
    })
    if (duplicate) {
      return { ok: true, turn: toTurnView(duplicate), duplicateOf: (duplicate as GroupTurn).id }
    }
    await publishCurrent(settings)

    for (const member of parsed.targets) {
      enqueue(member, () => runJob(turn.id, member, parsed.body, settings))
    }
    orca.log(
      `群聊中控台：群回合 ${turn.id}（clientTurnId ${input.clientTurnId}）→ ${parsed.targets.join('、')}，不重试`
    )
    return { ok: true, turn: toTurnView(turn), duplicateOf: null }
  })

  orca.panels.handle('group.probe', async (): Promise<BridgeProbeView> => {
    const settings = await settingsNow()
    const roster = await rosterNow()
    const checkedAt = Date.now()
    const result = await apply(settings).probe()
    const members: MemberStatusView[] = membersView(settings, roster, null).map((member) => {
      const rows = result.ok ? result.value.members : []
      // The bridge answers one row per member it was asked about, and echoes the
      // member id back. Nothing here re-selects a tab by URL prefix: that guess is
      // exactly what the exact local binding replaced. A missing row stays unbound.
      const found =
        rows.find((row) => row.member === member.member) ?? rows[MEMBERS.indexOf(member.member)]
      const matches = !!found?.bound && !!found.url && found.url.startsWith(member.urlPrefix)
      return {
        ...member,
        bound: matches,
        pageId: found?.pageId ?? null,
        url: found?.url ?? null,
        conversationKey: found?.conversationKey ?? null,
        conversationAnchor: found?.conversationAnchor ?? null,
        conversationAnchorKind: found?.conversationAnchorKind ?? null,
        detail:
          found?.detail ??
          (result.ok ? '没有这个成员的绑定行' : result.message),
        draft: found?.draft ?? false,
        checkedAt,
        readiness: memberReadiness({
          gated: member.gated,
          bridgeEnabled: settings.bridgeEnabled,
          scriptConfigured: settings.bridgeScript.trim() !== '',
          liveWrites: settings.liveWrites,
          probeError: result.ok ? null : result.code ?? 'probe_failed',
          bound: matches,
          checkedAt
        })
      }
    })
    const selected = members.filter((row) => row.selected)
    const allBound = selected.length > 0 && selected.every((row) => row.bound)
    const view: BridgeProbeView = {
      ok: result.ok,
      code: result.ok ? null : result.code,
      message: result.ok
        ? allBound
          ? `已选 ${selected.length} 个成员标签页均已绑定`
          : '并非所有已选成员都绑定成功'
        : result.message,
      checkedAt,
      members
    }
    await orca.storage.set(KEY_PROBE, view as never)
    await publishCurrent(settings)
    return view
  })

  orca.panels.handle('group.refresh', async ({ member }) => {
    const settings = await settingsNow()
    const target = targetOf(member)
    const latest = [...(await turnsNow())]
      .reverse()
      .find((turn) => turn.members.some((row) => row.member === member && row.state === 'waiting'))
    if (latest) {
      const row = latest.members.find((entry) => entry.member === member) as MemberResult
      const anchor = row.anchor as Anchor | null
      if (anchor && row.pageId) {
        const read = await apply(settings).read(target, row.pageId)
        if (read.ok && read.value.model) {
          const verdict = assessTurn(
            read.value.model,
            anchor,
            { hash: null, reads: row.reads, stableReads: 0 },
            { settleReads: settings.settleReads, submittedText: latest.body }
          )
          const base = { reads: verdict.reads, stableReads: verdict.stableReads, updatedAt: Date.now() }
          const patch: JobPatch =
            verdict.state === 'complete'
              ? { state: 'complete', reason: verdict.reason, replyText: verdict.text, ...base }
              : verdict.state === 'error'
                ? {
                    state: 'error',
                    reason: verdict.reason,
                    errorCode: verdict.reason,
                    errorMessage: `读取判定为 ${verdict.reason}`,
                    ...base
                  }
                : { state: 'waiting', reason: verdict.reason, ...base }
          await updateTurns((current) => patchMember(current, latest.id, member, patch))
          await publishCurrent(settings)
        }
      }
    }
    return { state: await stateNow() }
  })

  /**
   * Read-only recovery of the newest turn's delivery-unproven rows.
   *
   * A submit whose acceptance could not be proven inside the write segment is a
   * POSSIBLE delivery, so this asks each uncertain member's page once more and lets
   * strict same-turn ownership decide: our question must be the newest rendered user
   * turn, exactly one match, with the page's own paired answer. Nothing is clicked,
   * nothing is typed, nothing is resent, and an older turn is never back-filled -
   * a page that has moved on stays unproven.
   */
  orca.panels.handle('group.reconcile', async () => {
    const settings = await settingsNow()
    const resolved: { member: MemberId; state: string; reason: string }[] = []
    const unresolved: { member: MemberId; reason: string }[] = []
    const refreshed: { member: MemberId; from: number; to: number }[] = []
    const preflight: { member: MemberId; blocked: boolean; reason: string }[] = []
    const turns = await turnsNow()
    const newest = turns.length > 0 ? turns[turns.length - 1] : null
    let checked = 0
    if (newest) {
      const live = apply(settings)
      for (const row of newest.members) {
        // A row that is still being worked on belongs to its own job, not to this
        // read-only pass.
        if (row.state === 'queued' || row.state === 'submitting' || row.state === 'waiting') continue
        // Either the error code or the deciding reason may be the one that makes a
        // row re-examinable (a recovered row carries its reason, not an error code).
        const recheckable =
          RE_CHECKABLE.has(row.errorCode ?? '') || RE_CHECKABLE.has(row.reason ?? '')
        const hasText = row.state === 'complete' && row.replyText !== null && row.replyText !== ''
        if (!recheckable && !hasText) continue
        // A completed row is not re-judged here, but its TEXT is re-derived from the
        // page with the reader as it is now (a reader defect fixed after the fact
        // must not leave polluted text in the record forever). Only the text moves;
        // state, reason and every other row are left alone.
        if (!recheckable) {
          const again = await live.read(targetOf(row.member), row.pageId)
          if (!again.ok || !again.value.model) continue
          const fresh = reconcileDeliveredTurn({
            model: again.value.model,
            body: newest.body,
            conversationKey: row.anchor?.conversationKey ?? again.value.conversationKey
          })
          if (fresh.kind !== 'complete' || fresh.text === row.replyText) continue
          await updateTurns((current) =>
            patchMember(current, newest.id, row.member, {
              replyText: fresh.text,
              updatedAt: Date.now()
            })
          )
          refreshed.push({
            member: row.member,
            from: row.replyText === null ? 0 : row.replyText.length,
            to: fresh.text.length
          })
          continue
        }
        checked += 1
        const read = await live.read(targetOf(row.member), row.pageId)
        if (!read.ok) {
          unresolved.push({ member: row.member, reason: read.code })
          continue
        }
        if (!read.value.model) {
          unresolved.push({ member: row.member, reason: 'page_model_unavailable' })
          continue
        }
        const outcome = reconcileDeliveredTurn({
          model: read.value.model,
          body: newest.body,
          conversationKey: row.anchor?.conversationKey ?? read.value.conversationKey,
          earlierUnanswered: previousUnfinishedQuestion(turns, row.member, newest.id),
          retryBaseline: row.retry ? { turns: row.retry.turns, answers: row.retry.answers } : null
        })
        if (outcome.kind === 'unproven') {
          unresolved.push({ member: row.member, reason: outcome.reason })
          continue
        }
        const base = {
          anchor: row.anchor ?? anchorOf(newest.body, read.value.conversationKey),
          pageId: read.value.pageId ?? row.pageId,
          updatedAt: Date.now()
        }
        const patch: JobPatch =
          outcome.kind === 'complete'
            ? {
                state: 'complete',
                reason: outcome.reason,
                replyText: outcome.text,
                errorCode: null,
                errorMessage: null,
                ...base
              }
            : {
                state: 'error',
                reason: outcome.reason,
                replyText: null,
                errorCode: outcome.reason,
                errorMessage: describeErrorCode(outcome.reason),
                ...base
              }
        await updateTurns((current) => patchMember(current, newest.id, row.member, patch))
        resolved.push({ member: row.member, state: patch.state, reason: outcome.reason })
      }
      // Would the NEXT dispatch to each of these members be refused? Read-only, and
      // reported so the guard can never look like a permanent lock: it is a fact
      // about the page at this moment, not about history.
      for (const row of newest.members) {
        // Only a member whose newest row is not complete can still be waiting on
        // something; a completed row's page is idle by definition of the record.
        if (row.state === 'complete') continue
        const read = await live.read(targetOf(row.member), row.pageId)
        if (!read.ok || !read.value.model) {
          preflight.push({
            member: row.member,
            blocked: false,
            reason: read.ok ? 'page_model_unavailable' : read.code
          })
          continue
        }
        const gate = dispatchGate(read.value.model)
        preflight.push({ member: row.member, blocked: gate.blocked, reason: gate.reason })
      }
      if (checked > 0 || refreshed.length > 0) await publishCurrent(settings)
    }
    orca.log(
      `群聊中控台：只读核对 ${newest?.id ?? '（无群回合）'} 的 ${checked} 个未证实投递，已解决 ${resolved.length}，仍未证实 ${unresolved.length}，重取文本 ${refreshed.length}`
    )
    return {
      turnId: newest?.id ?? null,
      checked,
      resolved,
      unresolved,
      refreshed,
      preflight,
      state: await stateNow()
    }
  })

  /**
   * One targeted re-send of ONE row, at most once.
   *
   * It exists for the single situation where a row provably never reached the page:
   * the dispatch was refused before anything was typed. Before claiming, the page is
   * read once (read-only) and the ORIGINAL prompt text must be absent from it - a
   * message that may already be there is never sent again. The claim itself happens
   * inside the serialized turn write, so two callers cannot both win, and the job
   * then runs against the same bound tab with the same, unchanged text.
   */
  orca.panels.handle('group.retry', async ({ member }): Promise<RetryOutcome> => {
    const settings = await settingsNow()
    const turns = await turnsNow()
    const newest = turns.length > 0 ? turns[turns.length - 1] : null
    if (!newest) return { ok: false, code: 'no_turn', message: '还没有群回合，没有可补发的行。' }
    const row = newest.members.find((entry) => entry.member === member)
    if (!row) {
      return { ok: false, code: 'no_row', message: `最新一条群消息里没有 ${MEMBER_LABELS[member]}。` }
    }
    if (row.state !== 'error' || !PRE_WRITE_REFUSALS.has(row.errorCode ?? '')) {
      return {
        ok: false,
        code: 'not_pre_write_refusal',
        message: `${MEMBER_LABELS[member]} 这一行不是「发送前就被挡下」的状态，不补发（它可能已经到达页面）。`
      }
    }
    if (row.reads > 0 || row.anchor !== null || (row.replyText ?? '') !== '') {
      return {
        ok: false,
        code: 'may_have_sent',
        message: `${MEMBER_LABELS[member]} 这一行带有发送过的痕迹，按规则不补发；需要判断请用「核对」。`
      }
    }
    // Read the page once: the original text must not be rendered there already.
    const live = apply(settings)
    const before = await live.read(targetOf(member), row.pageId)
    if (!before.ok) return { ok: false, code: before.code, message: before.message }
    if (!before.value.model) {
      return { ok: false, code: 'page_model_unavailable', message: '读不到该成员的页面，未补发。' }
    }
    const rendered = before.value.model.turns.map(normalize)
    if (rendered.includes(normalize(newest.body))) {
      return {
        ok: false,
        code: 'already_delivered',
        message: '页面上已经有这条提问，绝不重发；请用「核对」按页面事实补全。'
      }
    }
    const gate = dispatchGate(before.value.model)
    if (gate.blocked) {
      return { ok: false, code: 'page_busy', message: describeErrorCode('page_busy') }
    }

    // Atomic claim: inside the one serialized turn write, re-check the row and flip it
    // to a live state. A second call finds it not refused any more and stops.
    let claimed = false
    await updateTurns((current) => {
      const turn = current.find((entry) => entry.id === newest.id)
      const found = turn?.members.find((entry) => entry.member === member)
      if (!turn || !found) return current
      if (found.state !== 'error' || !PRE_WRITE_REFUSALS.has(found.errorCode ?? '')) return current
      if (found.reads > 0 || found.anchor !== null || (found.replyText ?? '') !== '') return current
      claimed = true
      return patchMember(current, newest.id, member, {
        state: 'submitting',
        reason: 'retry_claimed',
        errorCode: null,
        errorMessage: null,
        pageId: found.pageId ?? before.value.pageId,
        // The clean baseline: page idle, our prompt absent, this many turns/answers.
        retry: {
          at: Date.now(),
          turns: before.value.model ? before.value.model.turns.length : 0,
          answers: before.value.model ? before.value.model.answers.length : 0
        },
        updatedAt: Date.now()
      })
    })
    if (!claimed) {
      return { ok: false, code: 'already_claimed', message: '这一行已经被补发过或正在补发，未再发送。' }
    }
    await publishCurrent(settings)
    orca.log(`群聊中控台：补发 ${newest.id} 的 ${member}（仅此一行，最多一次，正文未改）`)
    enqueue(member, () => runJob(newest.id, member, newest.body, settings))
    return {
      ok: true,
      turnId: newest.id,
      member,
      claimed: true,
      message: `已补发 ${MEMBER_LABELS[member]} 这一行：正文与原来完全一致，只发这一行、最多一次。`
    }
  })

  /**
   * Copies ONE bubble that the OPERATOR pointed at into the row, as an explicitly
   * sourced supplement.
   *
   * The operator names the bubble by its position on the page; the plugin reads that
   * bubble's text from the page itself, checks that our own question is rendered
   * exactly once and that the bubble sits at or after it, and never touches the row's
   * own attribution. Nothing is typed and nothing is sent. The same bubble can never
   * be added twice.
   */
  orca.panels.handle('group.supplement', async ({ member, answerIndex }): Promise<SupplementOutcome> => {
    const settings = await settingsNow()
    const turns = await turnsNow()
    const newest = turns.length > 0 ? turns[turns.length - 1] : null
    if (!newest) return { ok: false, code: 'no_turn', message: '还没有群回合，没有可补录的行。' }
    const row = newest.members.find((entry) => entry.member === member)
    if (!row) return { ok: false, code: 'no_row', message: `最新一条群消息里没有 ${MEMBER_LABELS[member]}。` }
    if (row.state !== 'error' || !DELIVERED_UNANSWERED.has(row.errorCode ?? '')) {
      return {
        ok: false,
        code: 'not_delivered_unanswered',
        message: `${MEMBER_LABELS[member]} 这一行不是「已送达但本回合没有回答」，不需要网页补录。`
      }
    }
    const live = apply(settings)
    const read = await live.read(targetOf(member), row.pageId)
    if (!read.ok) return { ok: false, code: read.code, message: read.message }
    const model = read.value.model
    if (!model) {
      return { ok: false, code: 'page_model_unavailable', message: '读不到该成员的页面，未补录。' }
    }
    const anchor = row.anchor ?? anchorOf(newest.body, read.value.conversationKey)
    const located = locateOwnTurn(model, anchor)
    if (located.kind === 'absent' || located.kind === 'ambiguous') {
      return {
        ok: false,
        code: `own_turn_${located.kind}`,
        message: '页面上找不到唯一的那条我们自己的提问，未补录（不按内容猜）。'
      }
    }
    const index = Math.trunc(answerIndex)
    if (!(index >= 0 && index < model.answers.length)) {
      return { ok: false, code: 'answer_index_out_of_range', message: `页面上只有 ${model.answers.length} 条回复，没有第 ${index + 1} 条。` }
    }
    const bubble = model.answers[index]
    const text = bubble.text.trim()
    if (text === '') return { ok: false, code: 'answer_empty', message: '那一条回复没有可读正文。' }
    if (typeof bubble.turn !== 'number' || bubble.turn < located.index) {
      return {
        ok: false,
        code: 'answer_before_own_turn',
        message: '那一条排在我们提问之前，不属于后续追问，未补录。'
      }
    }
    const pageId = read.value.pageId ?? row.pageId ?? null
    if (row.supplement && row.supplement.answerIndex === index && row.supplement.pageId === pageId) {
      return { ok: true, already: true, text: row.supplement.text, state: await stateNow() }
    }
    const supplement = {
      text,
      source: `网页补录 · 后续追问后出现（该页第 ${index + 1} 条回复，未计入本回合归属）`,
      at: Date.now(),
      answerIndex: index,
      turnIndex: located.index,
      pageId
    }
    await updateTurns((current) => patchMember(current, newest.id, member, { supplement }))
    const state = await publishCurrent(settings)
    orca.log(`群聊中控台：为 ${newest.id} 的 ${member} 补录页面第 ${index + 1} 条回复（正文取自页面，归属未改）`)
    return { ok: true, already: false, text, state }
  })

  orca.panels.handle('group.roster', async ({ members }) => {
    const rejected = (members ?? []).filter((member) => !MEMBERS.includes(member as MemberId))
    const kept = MEMBERS.filter((member) => (members ?? []).includes(member))
    await orca.storage.set(KEY_ROSTER, kept as never)
    const state = await publishCurrent()
    return { state, rejected: rejected.map((member) => String(member)) }
  })

  /**
   * Forgets this panel's own recorded group turns - nothing else.
   *
   * The check and the write happen inside the same serialized turn write, so a job
   * that starts or finishes at this moment cannot be half-erased: either nothing is
   * running and the record is cleared in one go, or one row is still in flight and
   * nothing at all is removed.
   */
  orca.panels.handle('group.clear', async (): Promise<ClearOutcome> => {
    let busy = 0
    let removed = 0
    const done = updateTurns((current) => {
      busy = current.reduce((count, turn) => count + turn.members.filter(isLive).length, 0)
      if (busy > 0) return current
      removed = current.length
      return []
    })
    await done
    const state = await publishCurrent()
    if (busy > 0) {
      return {
        ok: false,
        code: 'turn_in_flight',
        message: `还有 ${busy} 个成员的结果没有结束，未清理任何记录；等它们都结束再清。`,
        state
      }
    }
    return { ok: true, removed, state }
  })

  /**
   * Read-only replay: reads the member's tab and reports what ownership decides for
   * one question now. No submit, no write, no state change — the tool for checking a
   * result that was proven invalid before deciding what to do about it.
   */
  orca.panels.handle('group.replay', async ({ member, body }) => {
    const settings = await settingsNow()
    const target = targetOf(member)
    const live = apply(settings)
    const read = await live.read(target, null)
    const empty = {
      member,
      userTurn: null as number | null,
      renderedUserTurns: 0,
      answers: 0,
      text: '',
      errorCode: null as string | null,
      errorMessage: null as string | null
    }
    if (!read.ok) {
      return { ...empty, state: 'error' as const, reason: read.code, errorCode: read.code, errorMessage: read.message }
    }
    if (!read.value.model) {
      return { ...empty, state: 'error' as const, reason: 'page_model_unavailable', errorCode: 'page_model_unavailable', errorMessage: read.value.detail }
    }
    const model = read.value.model
    const anchor = {
      questionFingerprint: questionFingerprint(body),
      questionText: normalize(body),
      userTurnIndex: null,
      turnIndex: null,
      answerCount: 0,
      baseline: [],
      conversationKey: read.value.conversationKey
    }
    const located = locateOwnTurn(model, anchor)
    // A replay takes two reads, so a page with no completion signal of its own is
    // judged by the same quiescence rule the live job uses instead of reporting a
    // stability state that can never resolve in one read.
    let verdict = assessTurn(model, anchor, { hash: null, reads: 0, stableReads: 0 }, {
      settleReads: settings.settleReads,
      submittedText: body
    })
    // The quiescence rule needs `settleReads + 1` identical reads, so a replay
    // takes exactly that many - and stops the moment a verdict is reached.
    for (let attempt = 0; attempt < settings.settleReads && verdict.reason === 'waiting_for_stability'; attempt += 1) {
      const again = await live.read(target, null)
      if (!again.ok || !again.value.model) break
      verdict = assessTurn(again.value.model, anchor, { hash: verdict.hash, reads: verdict.reads, stableReads: verdict.stableReads }, {
        settleReads: settings.settleReads,
        submittedText: body
      })
    }
    return {
      member,
      state: verdict.state,
      reason: verdict.reason,
      userTurn: located.kind === 'unique' ? located.index : located.kind === 'superseded' ? located.index : null,
      renderedUserTurns: located.renderedUserTurns,
      answers: model.answers.length,
      text: verdict.text,
      errorCode: null,
      errorMessage: null
    }
  })

  /**
   * Scoped repair: removes only the turns named by id, so an operator can drop a
   * synthetic test whose result was proven invalid without losing real history.
   */
  orca.panels.handle('group.drop', async ({ ids }) => {
    const wanted = Array.isArray(ids) ? ids.filter((id) => typeof id === 'string') : []
    const before = await turnsNow()
    const after = await updateTurns((current) => dropTurns(current, wanted))
    const state = await publishCurrent()
    return { removed: before.length - after.length, state }
  })

  orca.panels.handle('group.diag', async (): Promise<TransportDiagView> => {
    const settings = await settingsNow()
    const live = apply(settings)
    const before = live.describe()
    let spawn = true
    let detail = ''
    try {
      await live.probe()
      detail = '固定子进程可用'
    } catch (error) {
      spawn = false
      detail = error instanceof Error ? error.message : String(error)
    }
    const after = live.describe()
    return {
      spawn: spawn || before.running || after.running,
      running: after.running,
      pid: after.pid,
      command: after.command,
      detail
    }
  })

  // Only the keys this plugin declares, and only with the type it declared them as.
  const SETTINGS_KEYS: Record<string, 'string' | 'boolean' | 'number'> = {
    'bridge.enabled': 'boolean',
    'bridge.script': 'string',
    'bridge.pwsh': 'string',
    'bridge.orcaCli': 'string',
    'bridge.liveWrites': 'boolean',
    'bridge.replyTimeoutMs': 'number',
    'relay.workspaceId': 'string',
    'ui.statusCollapsed': 'boolean',
    'relay.botId': 'string',
    'wait.pollMs': 'number',
    'wait.deadlineMs': 'number',
    'wait.settleReads': 'number'
  }

  orca.panels.handle('group.configure', async ({ patch }) => {
    const saved: string[] = []
    const rejected: string[] = []
    for (const [key, value] of Object.entries(patch ?? {})) {
      const expected = SETTINGS_KEYS[key]
      if (!expected || typeof value !== expected) {
        rejected.push(key)
        continue
      }
      if (expected === 'number' && (value as number) <= 0) {
        rejected.push(key)
        continue
      }
      await orca.settings.set(key, value as never)
      saved.push(key)
    }
    const state = await publishCurrent()
    return { state, saved, rejected }
  })

  orca.commands.register('group-console.probe', async () => {
    const settings = await settingsNow()
    const result = await apply(settings).probe()
    return result.ok ? '群聊中控台：探测完成' : `群聊中控台：探测失败（${result.code}）`
  })

  // The SDK has no method that opens a plugin's own panel; ask the host for one
  // rather than pretending, and say what to do when there is none.
  orca.commands.register('group-console.open', async () => {
    for (const method of ['panels.open', 'panel.open']) {
      if (orca.host.has(method)) {
        await orca.host.call(method as never, { panelId: 'group-console' } as never)
        return '已打开群聊中控台面板'
      }
    }
    return '请从 Orca 的面板列表打开「群聊中控台」：插件 SDK 没有打开自身面板的宿主方法。'
  })

  /**
   * A restart kills every in-flight job, so any row still marked live is stale.
   * Each one is resolved once, read-only, with the anchor stored at submit time:
   * either it is proven complete, or it becomes an explicit
   * `interrupted_by_reload`. It is never resubmitted and never left as a
   * `waiting` row that can never move.
   */
  async function sweepOnStartup(): Promise<void> {
    try {
      const settings = await settingsNow()
      const turns = await turnsNow()
      if (!turns.some((turn) => turn.members.some(isLive))) return
      if (settings.bridgeEnabled) apply(settings)
      const { turns: next, report } = await recoverInterrupted(turns, {
        targetFor: (member) => targetOf(member),
        read: (target, pageId) => bridge.read(target, pageId),
        settleReads: settings.settleReads,
        now: () => Date.now()
      })
      await persist(next)
      await publishCurrent(settings)
      orca.log(
        `群聊中控台：重启核对 ${report.checked} 个进行中的成员，恢复完成 ${report.completed}，标记中断 ${report.interrupted}`
      )
    } catch (error) {
      orca.log(`群聊中控台：重启核对失败 ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  void sweepOnStartup()

  orca.log('群聊中控台 worker 已启动（固定子进程桥，无终端）')
}

/** Stops the one bridge child this plugin started; Orca waits up to 2 s for this. */
export async function deactivate(): Promise<void> {
  const bridge = activeBridge
  activeBridge = null
  if (bridge) await bridge.stop()
}

let activeBridge: Bridge | null = null
