// The narrow bridge: the ONLY way this plugin reaches the embedded browser.
//
// The plugin SDK has no browser, tab or eval method and no shell or exec helper.
// What a `trusted-worker` plugin does have is its own Node process, so - exactly
// like the installed MIT Muse plugin - this plugin starts ONE fixed child process
// and talks to it in JSON lines:
//
//   * `shell: false` with a native argument array: nothing is shell-parsed, and no
//     operator text can reach an argument;
//   * the command and args are built here from operator-set settings, never from
//     anything the panel sends (the panel can only name a member and a body);
//   * the verbs are a closed set: probe / read / submit / stop. There is no "run";
//   * every browser call inside that child goes through this repository's already
//     validated binding (`orca tab list` / `tab show` / `fill` / `keypress` /
//     `eval --page`), so there is no second way to touch a page;
//   * a submit additionally needs this plugin's own live-write gate, and the child
//     checks its own `allowWrite` argument as well.
import type { Anchor, PageModel } from './model'
import type { ProcessPort, ProcessSpec } from './process'
import type { MemberId } from './targets'

/** Only what this file needs from `orca.host.call`. */
export type HostCall = (method: string, params: Record<string, unknown>) => Promise<unknown>

export type MemberTarget = {
  member: MemberId
  label: string
  /** The exact URL prefix from the operator's own binding. */
  urlPrefix: string
  /** Exact hosts allowed for that member's tab; nothing else is read or typed into. */
  hosts: string[]
}

export type BridgeSettings = {
  enabled: boolean
  /** Absolute path of the packaged bridge script. */
  scriptPath: string
  /** The fixed interpreter to run it with; 'pwsh' resolves from PATH. */
  pwsh: string
  /** Optional pinned Orca CLI path the child must use; empty means the child resolves it. */
  orcaCli: string
  liveWrites: boolean
  /**
   * The one workspace the member tabs live in (`relay.workspaceId`). Every request
   * names it, so the child can never widen the scope to "all tabs": a tab listing,
   * an exact page id and a conversation are only verifiable inside one named
   * workspace, and a request without one is refused instead of broadened.
   */
  workspaceId: string
  members: MemberTarget[]
  /** How long one request may take before it is reported as unanswered. */
  replyTimeoutMs: number
  /** How long the child may take to report that it is listening. */
  readyTimeoutMs: number
}

export type MemberRead = {
  /** Which member this row answers for; the bridge always echoes it back. */
  member: string | null
  bound: boolean
  detail: string
  pageId: string | null
  url: string | null
  conversationKey: string | null
  /**
   * Which in-page conversation identity the local binding proved, and how:
   * `selector` (an exact row selector such as Hark's [data-message-id="…"]) or
   * `text` (the folded fingerprint of the first rendered user turn). Null when the
   * member's URL already carries its conversation id.
   */
  conversationAnchor: string | null
  conversationAnchorKind: string | null
  draft: boolean
  model: PageModel | null
}

export type BridgeFailure = { ok: false; code: string; message: string }
export type BridgeSuccess<T> = { ok: true; value: T }
export type BridgeResult<T> = BridgeSuccess<T> | BridgeFailure

/** What the worker needs from a bridge, so tests can stand one in. */
export type Bridge = {
  retarget(next: BridgeSettings): void
  probe(): Promise<BridgeResult<{ members: MemberRead[]; notes: string }>>
  read(member: MemberTarget, pageId: string | null): Promise<BridgeResult<MemberRead>>
  submit(member: MemberTarget, pageId: string, text: string): Promise<BridgeResult<Anchor>>
  stop(): Promise<void>
  /** One line about the transport's state, for the panel and the report. */
  describe(): { running: boolean; pid: string | null; command: string }
}

const REPLY_PREFIX = '@@GCS '
const POLL_MS = 50

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function asAnchor(value: unknown): Anchor {
  const record = isRecord(value) ? value : {}
  return {
    questionFingerprint: asString(record.questionFingerprint) ?? '',
    questionText: asString(record.questionText) ?? '',
    conversationKey: asString(record.conversationKey)
  }
}

function asModel(value: unknown): PageModel {
  const record = isRecord(value) ? value : {}
  const rawAnswers = Array.isArray(record.answers) ? record.answers : []
  const answers = rawAnswers.map((entry, index) => {
    const row = isRecord(entry) ? entry : {}
    return {
      index: typeof row.index === 'number' ? row.index : index,
      turn: typeof row.turn === 'number' ? row.turn : null,
      text: asString(row.text) ?? ''
    }
  })
  const bool = (value: unknown): boolean | null => (typeof value === 'boolean' ? value : null)
  const rawTurns = Array.isArray(record.turns) ? record.turns : []
  return {
    pageId: asString(record.pageId),
    url: asString(record.url),
    conversationKey: asString(record.conversationKey),
    turns: rawTurns.map((entry) => (typeof entry === 'string' ? entry : '')),
    answers,
    streaming: bool(record.streaming),
    complete: bool(record.complete),
    pendingTurn: bool(record.pendingTurn),
    composerText: asString(record.composerText),
    deliveryError: asString(record.deliveryError)
  }
}

function memberReadFrom(row: unknown): MemberRead {
  const record = isRecord(row) ? row : {}
  return {
    member: asString(record.member),
    bound: record.bound === true,
    detail: asString(record.detail) ?? '',
    pageId: asString(record.pageId),
    url: asString(record.url),
    conversationKey: asString(record.conversationKey),
    conversationAnchor: asString(record.conversationAnchor),
    conversationAnchorKind: asString(record.conversationAnchorKind),
    draft: record.draft === true,
    model: record.model ? asModel(record.model) : null
  }
}

function fail(reply: Record<string, unknown>): BridgeFailure {
  return {
    ok: false,
    code: asString(reply.code) ?? 'bridge_refused',
    message: asString(reply.message) ?? '桥拒绝了这次调用。'
  }
}

function failure(error: unknown): BridgeFailure {
  const code = isRecord(error) ? asString(error.code) : null
  const message = error instanceof Error ? error.message : String(error)
  return { ok: false, code: code ?? 'bridge_failed', message }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * One long-lived child process for this plugin's lifetime, driven with JSON lines
 * and answered on stdout with `@@GCS <id> <json>`. No process per turn.
 */
export class ProcessBridge implements Bridge {
  private settings: BridgeSettings
  private started = false
  private exiting = false
  private seq = 0
  private queue: Promise<unknown> = Promise.resolve()
  private waiting = new Map<string, (reply: Record<string, unknown>) => void>()
  private ready = false
  private pid: string | null = null
  private commandLine = ''
  private pendingStop: Promise<void> | null = null

  constructor(
    private readonly process: ProcessPort,
    settings: BridgeSettings,
    private readonly sleepFn: (ms: number) => Promise<void> = sleep
  ) {
    this.settings = settings
    this.process.onLine((line) => this.handleLine(line))
    this.process.onExit(() => {
      this.started = false
      this.ready = false
      this.pid = null
      this.exiting = false
    })
  }

  retarget(next: BridgeSettings): void {
    const moved =
      next.scriptPath !== this.settings.scriptPath ||
      next.pwsh !== this.settings.pwsh ||
      next.orcaCli !== this.settings.orcaCli
    this.settings = next
    // A different interpreter or script means the running child is the wrong one.
    // The stop is remembered so the next request cannot start a new child before
    // the old one is gone (and cannot have it killed by that late stop).
    if (moved && this.started) this.pendingStop = this.stop()
  }

  describe(): { running: boolean; pid: string | null; command: string } {
    return { running: this.process.running(), pid: this.pid, command: this.commandLine }
  }

  /** Why the bridge cannot be used at all, or null when it can be started. */
  unavailableReason(): { code: string; message: string } | null {
    if (!this.settings.enabled) {
      return { code: 'bridge_disabled', message: '桥未启用：在插件设置里打开 bridge.enabled。' }
    }
    if (this.settings.scriptPath.trim() === '') {
      return {
        code: 'bridge_not_configured',
        message: '未配置桥脚本路径：把 bridge/GroupBridge.ps1 的绝对路径填进 bridge.script。'
      }
    }
    // Without a workspace there is no exact binding: the child would have to guess a
    // scope, and a guess is exactly what the look-alike-tab guard exists to prevent.
    if (this.settings.workspaceId.trim() === '') {
      return {
        code: 'workspace_not_configured',
        message:
          '未配置承载成员标签页的工作区（设置项 relay.workspaceId）；桥只按工作区精确绑定，绝不退回“全部标签页”。'
      }
    }
    return null
  }

  /** The exact scope every request names. Never `all`, never empty. */
  private scope(): string {
    return this.settings.workspaceId.trim()
  }

  /** The fixed argument array: interpreter, the script path, `serve`, nothing else. */
  private spec(): ProcessSpec {
    const args = ['-NoProfile', '-NonInteractive', '-File', this.settings.scriptPath, 'serve']
    if (this.settings.orcaCli.trim() !== '') args.push('-OrcaCli', this.settings.orcaCli.trim())
    return { command: this.settings.pwsh.trim() === '' ? 'pwsh' : this.settings.pwsh.trim(), args }
  }

  private async ensureStarted(): Promise<void> {
    if (this.pendingStop) {
      const pending = this.pendingStop
      this.pendingStop = null
      await pending
    }
    const reason = this.unavailableReason()
    if (reason) {
      const error = new Error(reason.message)
      ;(error as Error & { code?: string }).code = reason.code
      throw error
    }
    if (this.started && this.ready) return
    if (this.started && !this.ready) {
      // A build already in progress; wait for its ready line instead of starting another.
    } else {
      const spec = this.spec()
      this.commandLine = [spec.command, ...spec.args].join(' ')
      this.started = true
      await this.process.start(spec)
    }
    const deadline = Date.now() + this.settings.readyTimeoutMs
    while (Date.now() < deadline) {
      if (this.ready) return
      await this.sleepFn(POLL_MS)
    }
    this.started = false
    await this.stop()
    const stderr = this.process.stderrTail().trim()
    const error = new Error(
      `桥进程在 ${this.settings.readyTimeoutMs} ms 内没有就绪${stderr === '' ? '' : `：${stderr.slice(-400)}`}`
    )
    ;(error as Error & { code?: string }).code = 'bridge_not_ready'
    throw error
  }

  private handleLine(line: string): void {
    if (!line.startsWith(REPLY_PREFIX)) return
    const rest = line.slice(REPLY_PREFIX.length)
    const space = rest.indexOf(' ')
    if (space < 0) return
    const id = rest.slice(0, space)
    const body = rest.slice(space + 1).trim()
    if (id === 'ready') {
      this.ready = true
      try {
        const parsed = JSON.parse(body) as Record<string, unknown>
        this.pid = parsed.pid === undefined ? null : String(parsed.pid)
      } catch {
        this.pid = null
      }
      return
    }
    const resolve = this.waiting.get(id)
    if (!resolve) return
    this.waiting.delete(id)
    try {
      const parsed = JSON.parse(body)
      resolve(isRecord(parsed) ? parsed : { ok: false, code: 'bridge_bad_reply' })
    } catch {
      resolve({ ok: false, code: 'bridge_bad_reply', message: '桥回复的不是 JSON。' })
    }
  }

  private request(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const run = this.queue.then(() => this.exchange(payload))
    this.queue = run.catch(() => undefined)
    return run
  }

  private async exchange(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    await this.ensureStarted()
    this.seq += 1
    const id = `q${this.seq}`
    const line = JSON.stringify({ ...payload, id })
    const answered = new Promise<Record<string, unknown>>((resolve, reject) => {
      this.waiting.set(id, resolve)
      const timer = setTimeout(() => {
        this.waiting.delete(id)
        const error = new Error(`桥在 ${this.settings.replyTimeoutMs} ms 内没有回复 ${String(payload.op)} 请求。`)
        ;(error as Error & { code?: string }).code = 'bridge_no_reply'
        reject(error)
      }, this.settings.replyTimeoutMs)
      void timer
    })
    try {
      await this.process.write(line)
    } catch (error) {
      this.waiting.delete(id)
      this.started = false
      throw error
    }
    return answered
  }

  async stop(): Promise<void> {
    this.exiting = true
    await this.process.stop()
    this.started = false
    this.ready = false
    this.pid = null
    this.exiting = false
  }

  async probe(): Promise<BridgeResult<{ members: MemberRead[]; notes: string }>> {
    try {
      const reply = await this.request({
        op: 'probe',
        worktree: this.scope(),
        members: this.settings.members.map((target) => ({
          member: target.member,
          label: target.label,
          urlPrefix: target.urlPrefix,
          hosts: target.hosts
        }))
      })
      if (reply.ok !== true) return fail(reply)
      const rows = Array.isArray(reply.members) ? reply.members : []
      return {
        ok: true,
        value: { members: rows.map((row) => memberReadFrom(row)), notes: asString(reply.notes) ?? '' }
      }
    } catch (error) {
      return failure(error)
    }
  }

  async read(member: MemberTarget, pageId: string | null): Promise<BridgeResult<MemberRead>> {
    try {
      const reply = await this.request({
        op: 'read',
        worktree: this.scope(),
        member: member.member,
        urlPrefix: member.urlPrefix,
        hosts: member.hosts,
        pageId
      })
      if (reply.ok !== true) return fail(reply)
      return { ok: true, value: memberReadFrom(reply) }
    } catch (error) {
      return failure(error)
    }
  }

  async submit(member: MemberTarget, pageId: string, text: string): Promise<BridgeResult<Anchor>> {
    if (!this.settings.liveWrites) {
      return {
        ok: false,
        code: 'live_writes_disabled',
        message: '实写未开启（设置项 bridge.liveWrites）：已确认标签页可绑定，但没有向页面输入任何内容。'
      }
    }
    try {
      const reply = await this.request({
        op: 'submit',
        worktree: this.scope(),
        member: member.member,
        urlPrefix: member.urlPrefix,
        hosts: member.hosts,
        pageId,
        text,
        allowWrite: true
      })
      if (reply.ok !== true) return fail(reply)
      return { ok: true, value: asAnchor(reply.anchor) }
    } catch (error) {
      return failure(error)
    }
  }
}
