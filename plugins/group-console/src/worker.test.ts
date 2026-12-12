// Runs the real worker (activate(orca)) with a stand-in host and a stand-in
// bridge, so every group rule is exercised in Node without a page or a process.
import type { JsonValue } from 'orca'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'
import type { Bridge, BridgeResult, BridgeSettings, MemberRead, MemberTarget } from './core/bridge'
import type { Anchor, PageModel } from './core/model'
import { TURN_KEY } from './core/store'
import { MEMBERS, MEMBER_PREFIX } from './core/targets'

const baseSettings: Record<string, JsonValue> = {
  'bridge.enabled': true,
  'bridge.script': 'C:/plugins/group-console/bridge/GroupBridge.ps1',
  'bridge.pwsh': 'pwsh',
  'bridge.orcaCli': '',
  'bridge.liveWrites': false,
  'bridge.replyTimeoutMs': 5000,
  'relay.workspaceId': 'folder:test-workspace',
  'relay.botId': 'bot-test',
  'wait.pollMs': 1,
  'wait.deadlineMs': 4000,
  'wait.settleReads': 1
}

function pageModel(overrides: Partial<PageModel> = {}): PageModel {
  return {
    pageId: 'page-1',
    url: 'https://hark.com/chat',
    conversationKey: 'conv',
    turns: ['给个结论'],
    answers: [],
    streaming: null,
    complete: null,
    pendingTurn: null,
    composerText: '',
    deliveryError: null,
    ...overrides
  }
}

function readValue(overrides: Partial<MemberRead> = {}): MemberRead {
  return {
    member: 'hark',
    bound: true,
    detail: '读取完成',
    pageId: 'page-1',
    url: 'https://hark.com/chat',
    conversationKey: 'conv',
    conversationAnchor: null,
    conversationAnchorKind: null,
    draft: false,
    model: pageModel(),
    ...overrides
  }
}

type Plan = {
  read?: (index: number) => BridgeResult<MemberRead>
  probe?: () => BridgeResult<{ members: MemberRead[]; notes: string }>
  submit?: (index: number) => BridgeResult<Anchor>
}

/** A stand-in bridge: records calls, honours the live-write gate like the real one. */
function stubBridge(plan: Plan) {
  const seen = { reads: 0, probes: 0, submits: 0, settings: null as BridgeSettings | null }
  const factory = (): Bridge => ({
    retarget(next: BridgeSettings) {
      seen.settings = next
    },
    describe() {
      return { running: true, pid: '4242', command: 'pwsh -NoProfile -NonInteractive -File bridge serve' }
    },
    async probe() {
      seen.probes += 1
      return plan.probe ? plan.probe() : { ok: true, value: { members: [], notes: '' } }
    },
    async read(_target: MemberTarget, _pageId: string | null) {
      seen.reads += 1
      return plan.read ? plan.read(seen.reads) : { ok: true, value: readValue() }
    },
    async submit(_target: MemberTarget, _pageId: string, _text: string) {
      if (!seen.settings?.liveWrites) {
        return { ok: false, code: 'live_writes_disabled', message: '实写未开启' }
      }
      seen.submits += 1
      return plan.submit
        ? plan.submit(seen.submits)
        : { ok: true, value: { questionFingerprint: '',
    questionText: '', userTurnIndex: null, turnIndex: 1, answerCount: 0, baseline: [], conversationKey: 'conv' } }
    },
    async stop() {
      seen.submits += 0
    }
  })
  return { factory, seen }
}

async function mountWith(
  plan: Plan,
  settings: Record<string, JsonValue> = baseSettings,
  seeded?: unknown[]
) {
  const stub = stubBridge(plan)
  main.testing.bridgeFactory = stub.factory
  const options: Parameters<typeof mockHost>[0] = {
    capabilities: ['storage:own', 'settings:own', 'workspace:read'],
    settings,
    results: {
      'workspace.list': () => ({
        workspaces: [
          { id: 'folder:test-workspace', kind: 'folder', name: 'AI 中转台', path: 'C:/relay', branch: null, hostId: 'local' }
        ],
        truncated: false
      })
    }
  }
  // A turn already in this plugin's own storage, for the recovery rules that need
  // history to judge one.
  if (seeded) options.storage = { [TURN_KEY]: seeded as never }
  const host = mockHost(options)
  const worker = await mountWorker(main, { host })
  return { worker, host, seen: stub.seen }
}

async function settle(worker: { request: Function }, rounds = 300): Promise<any> {
  for (let i = 0; i < rounds; i += 1) {
    const state = await worker.request('group.state')
    const busy = state.turns.some((turn: any) =>
      turn.members.some(
        (row: any) => row.state === 'queued' || row.state === 'submitting' || row.state === 'waiting'
      )
    )
    if (!busy) return state
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  return worker.request('group.state')
}

test('默认只选 Hark 与 Muse网页，八个成员都列在面板状态里', async () => {
  const { worker } = await mountWith({})
  const state = await worker.request('group.state')
  assert.deepEqual(state.roster, ['hark', 'muse'])
  assert.equal(state.members.length, 8)
  assert.deepEqual(
    state.members.filter((row: any) => row.selected).map((row: any) => row.member),
    ['hark', 'muse']
  )
  // No member is gated: every reader now classifies user turns.
  assert.equal(state.members.every((row: any) => row.gated === null), true)
  assert.equal(state.members.every((row: any) => row.token.startsWith('@')), true)
  await worker.deactivate()
})

test('一次群发记录成一条群回合，实写关闭时每个成员都如实阻断', async () => {
  const { worker, host } = await mountWith({})
  await worker.request('group.roster', { members: ['claude', 'muse'] })
  const outcome = await worker.request('group.send', { clientTurnId: 'c1', text: '@全体 你好' })
  assert.deepEqual(outcome.ok && outcome.turn ? outcome.turn.targets : [], ['muse', 'claude'])
  const state = await settle(worker)
  assert.equal(state.turns.length, 1)
  assert.deepEqual(
    state.turns[0].members.map((row: any) => [row.member, row.state, row.errorCode, row.replyText]),
    [
      ['muse', 'blocked', 'live_writes_disabled', null],
      ['claude', 'blocked', 'live_writes_disabled', null]
    ]
  )
  assert.equal((host.data().storage[TURN_KEY] as unknown[]).length, 1)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('未知目标与未勾选成员在入口被拒绝，一个群回合都不落库', async () => {
  const { worker, host } = await mountWith({})
  const unknown = await worker.request('group.send', { clientTurnId: 'c2', text: '@Slack 在吗' })
  assert.equal(unknown.ok, false)
  assert.equal(unknown.code, 'unknown_target')
  const notSelected = await worker.request('group.send', { clientTurnId: 'c3', text: '@Claude 在吗' })
  assert.equal(notSelected.ok, false)
  assert.equal(notSelected.code, 'member_not_selected')
  assert.equal((host.data().storage[TURN_KEY] as unknown[] | undefined)?.length ?? 0, 0)
  await worker.deactivate()
})

test('勾选成员后可以点它，@全体 也只覆盖已勾选', async () => {
  const { worker } = await mountWith({})
  const updated = await worker.request('group.roster', { members: ['claude', 'muse'] })
  assert.deepEqual(updated.state.roster, ['muse', 'claude'])
  const all = await worker.request('group.send', { clientTurnId: 'c4', text: '@全体 说一句' })
  assert.equal(all.ok, true)
  assert.deepEqual(all.turn.targets, ['muse', 'claude'])
  await settle(worker)
  await worker.deactivate()
})

test('未勾选成员不会被 @全体 带上，也不会被自动启用', async () => {
  const { worker } = await mountWith({})
  await worker.request('group.roster', { members: ['muse'] })
  const outcome = await worker.request('group.send', { clientTurnId: 'c5', text: '@全体 只有 muse' })
  assert.equal(outcome.ok, true)
  assert.deepEqual(outcome.turn.targets, ['muse'])
  await settle(worker)
  await worker.deactivate()
})

test('同一条消息在窗口内不会派发第二次', async () => {
  const { worker } = await mountWith({})
  await worker.request('group.roster', { members: ['claude', 'muse'] })
  const first = await worker.request('group.send', { clientTurnId: 'c6', text: '@Claude 同一句' })
  const second = await worker.request('group.send', { clientTurnId: 'c7', text: '@Claude 同一句' })
  assert.equal(second.ok, true)
  assert.equal(second.ok, true)
  assert.equal(second.duplicateOf, first.ok ? first.turn.id : null)
  await settle(worker)
  assert.equal((await worker.request('group.state')).turns.length, 1)
  await worker.deactivate()
})

test('成员回复里出现的 @Muse 只是文字，绝不会被再次派发', async () => {
  const { worker } = await mountWith(
    {
      read: () => ({
        ok: true,
        value: readValue({
          model: pageModel({
            answers: [{ index: 0, turn: 0, text: '结论：请 @Muse 与 @Hark 一起复核。' }],
            complete: true
          })
        })
      })
    },
    { ...baseSettings, 'bridge.liveWrites': true }
  )
  await worker.request('group.roster', { members: ['claude', 'muse'] })
  const outcome = await worker.request('group.send', { clientTurnId: 'c8', text: '@Claude 给个结论' })
  assert.equal(outcome.ok, true)
  const state = await settle(worker)
  assert.equal(state.turns.length, 1)
  const claudeRow = state.turns[0].members.find((row: any) => row.member === 'claude')
  assert.equal(claudeRow.state, 'complete')
  assert.equal(claudeRow.replyText.includes('@Muse'), true)
  await worker.deactivate()
})

test('探测只为已勾选成员报事实，缺一个就不说全部绑定', async () => {
  const { worker } = await mountWith({
    probe: () => ({
      ok: true,
      value: {
        notes: '',
        members: [
          readValue({ bound: true, detail: '已绑定 · 可读取' }),
          readValue({ bound: false, pageId: null, url: null, detail: '未找到匹配该前缀的标签页' })
        ]
      }
    })
  })
  const probe = await worker.request('group.probe')
  assert.equal(probe.ok, true)
  assert.equal(probe.members[0].bound, true)
  assert.equal(probe.members[1].bound, false)
  assert.equal(probe.message, '并非所有已选成员都绑定成功')
  await worker.deactivate()
})

test('桥没有启用时探测如实失败，不伪造绑定', async () => {
  const { worker } = await mountWith({}, { ...baseSettings, 'bridge.enabled': false })
  const probe = await worker.request('group.probe')
  assert.equal(probe.members.every((row: any) => row.bound === false), true)
  await worker.deactivate()
})

test('桥设置里带的是配置的工作区，不是“全部”', async () => {
  const { worker, seen } = await mountWith({})
  await worker.request('group.probe')
  assert.equal(seen.settings?.workspaceId, 'folder:test-workspace')
  await worker.deactivate()
})

test('工作区为空时桥被告知为空，由桥拒绝而不是放大成全部标签页', async () => {
  const { worker, seen } = await mountWith({}, { ...baseSettings, 'relay.workspaceId': '   ' })
  await worker.request('group.probe')
  assert.equal(seen.settings?.workspaceId, '')
  await worker.deactivate()
})

test('面板显示中转台工作区关联；bot 只显示配置值并标注未核验', async () => {
  const { worker } = await mountWith({})
  const state = await worker.request('group.state')
  assert.equal(state.linkage.workspaceId, 'folder:test-workspace')
  assert.equal(state.linkage.workspaceName, 'AI 中转台')
  assert.equal(state.linkage.botId, 'bot-test')
  assert.equal(state.linkage.botVerified, false)
  assert.equal(state.linkage.note, '工作区已核对')
  await worker.deactivate()
})

test('只保存声明过的设置项，类型不符的一律拒绝', async () => {
  const { worker, host } = await mountWith({})
  const answer = await worker.request('group.configure', {
    patch: { 'bridge.script': 'C:/x.ps1', 'bridge.enabled': 'yes', 'shell.exec': 'rm -rf /' }
  })
  assert.deepEqual(answer.saved, ['bridge.script'])
  assert.deepEqual(answer.rejected.sort(), ['bridge.enabled', 'shell.exec'])
  assert.equal(host.data().settings['bridge.script'], 'C:/x.ps1')
  await worker.deactivate()
})

test('清理只删本面板的记录，且在有结果未结束时一条都不删', async () => {
  const { worker } = await mountWith({})
  await worker.request('group.send', { clientTurnId: 'c9', text: '@Muse 记一句' })
  // While the send is still running the clear is refused and nothing is removed.
  const busy = await worker.request('group.clear')
  assert.equal(busy.ok, false)
  assert.equal(busy.ok === false ? busy.code : '', 'turn_in_flight')
  await settle(worker)
  const cleared = await worker.request('group.clear')
  assert.equal(cleared.ok, true)
  assert.equal(cleared.ok === true ? cleared.removed : -1, 1)
  assert.equal((await worker.request('group.state')).turns.length, 0)
  // The roster is a preference, not history: it survives the clear.
  assert.equal((await worker.request('group.state')).members.filter((row: any) => row.selected).length, 2)
  await worker.deactivate()
})

test('旧的阻断卡片不给当前就绪贴标签：实写打开就是就绪，关掉就是已暂停', async () => {
  const allBound = () => ({
    ok: true as const,
    value: {
      notes: '',
      members: MEMBERS.map((member) =>
        readValue({ member, url: `${MEMBER_PREFIX[member]}x`, detail: '已绑定 · 可读取' })
      )
    }
  })
  const { worker } = await mountWith({ probe: allBound })
  await worker.request('group.roster', { members: [...MEMBERS] })
  // The old task ran while live writes were off, so its own card says blocked.
  const sent = await worker.request('group.send', { clientTurnId: 'c-old', text: '@全体 旧的一条' })
  assert.equal(sent.ok && sent.turn ? sent.turn.targets.length : 0, 8)
  const afterOld = await settle(worker)
  assert.equal(afterOld.turns[0].members.every((row: any) => row.state === 'blocked'), true)
  await worker.request('group.probe')

  // Writes on, bindings verified: that old card is history, readiness is ready.
  await worker.request('group.configure', { patch: { 'bridge.liveWrites': true } })
  const live = await worker.request('group.state')
  assert.equal(
    live.turns[0].members.every((row: any) => row.errorCode === 'live_writes_disabled'),
    true
  )
  assert.deepEqual([...new Set(live.members.map((row: any) => row.readiness.state))], ['ready'])

  // Writes off again: paused by its own reason, never "ready" and never a count of
  // connections pretending to be readiness.
  await worker.request('group.configure', { patch: { 'bridge.liveWrites': false } })
  const paused = await worker.request('group.state')
  assert.deepEqual([...new Set(paused.members.map((row: any) => row.readiness.state))], ['paused'])
  assert.equal(
    paused.members.every((row: any) => row.readiness.reason === 'live_writes_disabled'),
    true
  )
  await worker.deactivate()
})

test('卡片进行中不会把成员状态标成忙，终态后也不需要重新探测才是就绪', async () => {
  const allBound = () => ({
    ok: true as const,
    value: {
      notes: '',
      members: MEMBERS.map((member) =>
        readValue({ member, url: `${MEMBER_PREFIX[member]}x`, detail: '已绑定 · 可读取' })
      )
    }
  })
  // A page that never renders our turn keeps the row live for the whole deadline,
  // so the mid-flight reading is real rather than a race.
  const { worker, seen } = await mountWith(
    { probe: allBound },
    { ...baseSettings, 'bridge.liveWrites': true, 'wait.deadlineMs': 600, 'wait.pollMs': 20 }
  )
  await worker.request('group.roster', { members: [...MEMBERS] })
  await worker.request('group.probe')
  const probesBefore = seen.probes
  await worker.request('group.send', { clientTurnId: 'c-live', text: '@全体 只问一句' })
  await new Promise((resolve) => setTimeout(resolve, 30))
  const midFlight = await worker.request('group.state')
  assert.equal(
    midFlight.turns[0].members.some((row: any) =>
      row.state === 'queued' || row.state === 'submitting' || row.state === 'waiting'
    ),
    true
  )
  // In-flight detail belongs to the card; readiness is about the gate and binding.
  assert.deepEqual([...new Set(midFlight.members.map((row: any) => row.readiness.state))], ['ready'])
  const settled = await settle(worker)
  assert.equal(
    settled.turns[0].members.every((row: any) => row.state === 'error' || row.state === 'complete'),
    true
  )
  // Terminal rows, no new probe, still ready: nothing here caches a row lifecycle.
  assert.deepEqual([...new Set(settled.members.map((row: any) => row.readiness.state))], ['ready'])
  assert.equal(seen.probes, probesBefore)
  await worker.deactivate()
})

test('只读核对把未证实投递的成员补全在同一张卡上，不发送、不重点', async () => {
  let showAnswer = false
  const plan = {
    // Before the reconciliation pass the page renders no user turn at all, so the
    // send stays unproven; afterwards it shows our turn with its own answer.
    read: () => ({
      ok: true as const,
      value: readValue({
        model: showAnswer
          ? pageModel({
              turns: ['上一轮', '只问一句'],
              answers: [
                { index: 0, turn: 0, text: '旧回答' },
                { index: 1, turn: 1, text: 'ALPHA-1 / ALPHA-2 / ALPHA-3' }
              ],
              complete: true
            })
          : pageModel({ turns: ['上一轮'], answers: [{ index: 0, turn: 0, text: '旧回答' }] })
      })
    }),
    submit: () => ({
      ok: false as const,
      code: 'send_unverified_no_turn',
      message: '输入框里的正文已不在，但页面上没有出现对应的用户回合'
    })
  }
  const { worker, seen } = await mountWith(plan, {
    ...baseSettings,
    'bridge.liveWrites': true,
    'wait.deadlineMs': 300,
    'wait.pollMs': 20
  })
  await worker.request('group.roster', { members: ['hark'] })
  const sent = await worker.request('group.send', { clientTurnId: 'c-recon', text: '@Hark 只问一句' })
  assert.equal(sent.ok, true)
  const unproven = await settle(worker)
  const before = unproven.turns[0].members.find((row: any) => row.member === 'hark')
  assert.equal(before.state, 'error')
  assert.equal(before.errorCode, 'delivery_unconfirmed')
  assert.equal(seen.submits, 1)

  // The page now proves it: exactly one newest user turn of ours, with its answer.
  showAnswer = true
  const reconciled = await worker.request('group.reconcile')
  const after = reconciled.state.turns[0].members.find((row: any) => row.member === 'hark') as any
  assert.equal(reconciled.turnId, unproven.turns[0].id)
  assert.equal(reconciled.checked, 1)
  assert.deepEqual(reconciled.resolved, [
    { member: 'hark', state: 'complete', reason: 'reconciled_same_turn' }
  ])
  assert.equal(after.state, 'complete')
  assert.equal(after.reason, 'reconciled_same_turn')
  assert.equal(after.replyText, 'ALPHA-1 / ALPHA-2 / ALPHA-3')
  assert.equal(after.errorCode, null)
  // One click in total: the recovery sent nothing.
  assert.equal(seen.submits, 1)
  await worker.deactivate()
})

test('核对不会去补更早的那一条：页面已经走到更晚的回合就如实留着', async () => {
  let movedOn = false
  const { worker, seen } = await mountWith(
    {
      read: () => ({
        ok: true as const,
        value: readValue({
          model: movedOn
            ? pageModel({
                turns: ['上一轮', '只问一句', '更晚的一条'],
                answers: [
                  { index: 0, turn: 0, text: '旧回答' },
                  { index: 1, turn: 1, text: '这其实是我们的回答' }
                ],
                complete: true
              })
            : pageModel({ turns: ['上一轮'], answers: [{ index: 0, turn: 0, text: '旧回答' }] })
        })
      }),
      submit: () => ({
        ok: false as const,
        code: 'send_unverified_no_turn',
        message: '输入框里的正文已不在，但页面上没有出现对应的用户回合'
      })
    },
    { ...baseSettings, 'bridge.liveWrites': true, 'wait.deadlineMs': 300, 'wait.pollMs': 20 }
  )
  await worker.request('group.roster', { members: ['hark'] })
  await worker.request('group.send', { clientTurnId: 'c-recon2', text: '@Hark 只问一句' })
  const unproven = await settle(worker)
  assert.equal(
    unproven.turns[0].members.find((row: any) => row.member === 'hark').errorCode,
    'delivery_unconfirmed'
  )
  // The page has since moved on to a later turn, so nothing may be attributed to
  // ours any more - least of all the answer that sits under the later one.
  movedOn = true
  const reconciled = await worker.request('group.reconcile')
  const row = reconciled.state.turns[0].members.find((entry: any) => entry.member === 'hark') as any
  assert.equal(reconciled.checked, 1)
  // The page moved on while our turn DOES have a bubble of its own: nothing may be
  // attributed to it, so the row keeps its own record and the pass says why.
  assert.deepEqual(reconciled.resolved, [])
  assert.deepEqual(reconciled.unresolved, [
    { member: 'hark', reason: 'turn_advanced_without_answer' }
  ])
  assert.equal(row.errorCode, 'delivery_unconfirmed')
  assert.equal(row.replyText, null)
  assert.equal(seen.submits, 1)
  await worker.deactivate()
})

test('上一问紧挨着且没回答时，核对撤回那条恢复结论，只保留已证实送达', async () => {
  // The live Dot shape: two of our questions back to back, the earlier row never
  // completed, and the page pairs every bubble by order only. A previously recovered
  // "complete" must not survive that - the delivery is proven, the attribution is not.
  const earlier = {
    id: 'gt-90-fixture',
    createdAt: 1797000000000,
    raw: '上一问',
    body: '上一问',
    targets: ['hark'],
    key: 'gt-90-fixture',
    members: [
      {
        member: 'hark',
        state: 'error',
        reason: 'delivery_unconfirmed',
        replyText: null,
        errorCode: 'delivery_unconfirmed',
        errorMessage: '未证实',
        anchor: null,
        pageId: 'page-1',
        reads: 0,
        stableReads: 0,
        updatedAt: 1797000000000
      }
    ]
  }
  const newest = {
    id: 'gt-91-fixture',
    createdAt: 1797000006000,
    raw: '这一问',
    body: '这一问',
    targets: ['hark'],
    key: 'gt-91-fixture',
    members: [
      {
        member: 'hark',
        state: 'complete',
        reason: 'reconciled_same_turn',
        replyText: 'GREETING / ALPHA-1 / WEATHER-LINE',
        errorCode: null,
        errorMessage: null,
        anchor: null,
        pageId: 'page-1',
        reads: 0,
        stableReads: 0,
        updatedAt: 1797000006000
      }
    ]
  }
  const { worker, seen } = await mountWith(
    {
      read: () => ({
        ok: true as const,
        value: readValue({
          model: pageModel({
            turns: ['更早的一条', '上一问', '这一问'],
            answers: [
              { index: 0, turn: 0, text: '更早的回答' },
              { index: 1, turn: 2, text: '晚上好！' },
              { index: 2, turn: 2, text: 'ALPHA-1 / ALPHA-2 / ALPHA-3' },
              { index: 3, turn: 2, text: 'SUPPLEMENT-LINE-2' }
            ],
            complete: true
          })
        })
      })
    },
    { ...baseSettings, 'bridge.liveWrites': true },
    [earlier, newest]
  )
  const reconciled = await worker.request('group.reconcile')
  const row = reconciled.state.turns[0].members.find((entry: any) => entry.member === 'hark') as any
  assert.equal(reconciled.checked, 1)
  assert.deepEqual(reconciled.resolved, [
    { member: 'hark', state: 'error', reason: 'attribution_ambiguous' }
  ])
  assert.equal(row.state, 'error')
  assert.equal(row.errorCode, 'attribution_ambiguous')
  assert.equal(row.replyText, null)
  // The earlier turn keeps its own historic verdict, untouched.
  const old = reconciled.state.turns[1].members.find((entry: any) => entry.member === 'hark') as any
  assert.equal(old.state, 'error')
  assert.equal(old.errorCode, 'delivery_unconfirmed')
  assert.equal(seen.submits, 0)
  await worker.deactivate()
})

/** A stored turn whose one row was refused before anything was typed. */
function refusedTurn(id: string, body: string, member: 'hark' | 'muse' = 'hark', at = 1797000000000) {
  return {
    id,
    createdAt: at,
    raw: body,
    body,
    targets: [member],
    key: id,
    members: [
      {
        member,
        state: 'error',
        reason: 'prior_turn_unanswered',
        replyText: null,
        errorCode: 'prior_turn_unanswered',
        errorMessage: '发送前就被挡下',
        anchor: null,
        pageId: 'page-1',
        reads: 0,
        stableReads: 0,
        updatedAt: at
      }
    ]
  }
}

test('页面只是历史归属没结论时不再硬挡：稳定空闲就照常派发', async () => {
  // The measured complaint: a row whose ATTRIBUTION could not be proved was used to
  // block a brand-new dispatch even though the page was idle. Only real pending
  // state may block, so this send must go through exactly once.
  const { worker, seen } = await mountWith(
    {
      read: () => ({
        ok: true as const,
        value: readValue({
          model: pageModel({ turns: ['上一问'], answers: [], streaming: null, pendingTurn: null })
        })
      })
    },
    { ...baseSettings, 'bridge.liveWrites': true, 'wait.deadlineMs': 300, 'wait.pollMs': 20 },
    [refusedTurn('gt-60-fixture', '上一问')]
  )
  await worker.request('group.roster', { members: ['hark'] })
  const sent = await worker.request('group.send', { clientTurnId: 'c-idle', text: '@Hark 这一问' })
  assert.equal(sent.ok, true)
  await settle(worker)
  assert.equal(seen.submits, 1)
  await worker.deactivate()
})

test('页面自己说还在生成时才挡下派发，一个字都不输入', async () => {
  const { worker, seen } = await mountWith(
    {
      read: () => ({
        ok: true as const,
        value: readValue({ model: pageModel({ turns: ['上一问'], answers: [], streaming: true }) })
      })
    },
    { ...baseSettings, 'bridge.liveWrites': true, 'wait.deadlineMs': 300, 'wait.pollMs': 20 },
    [refusedTurn('gt-61-fixture', '上一问')]
  )
  await worker.request('group.roster', { members: ['hark'] })
  await worker.request('group.send', { clientTurnId: 'c-busy', text: '@Hark 这一问' })
  const state = await settle(worker)
  const row = state.turns[0].members.find((entry: any) => entry.member === 'hark') as any
  assert.equal(row.state, 'error')
  assert.equal(row.errorCode, 'page_busy')
  assert.equal(seen.submits, 0)
  await worker.deactivate()
})

test('补发只补这一行、最多一次：已渲染过就不发，认领后第二次被拒', async () => {
  let rendered = false
  const { worker, seen } = await mountWith(
    {
      read: () => ({
        ok: true as const,
        value: readValue({
          model: rendered
            ? pageModel({
                turns: ['上一问', '这一问'],
                answers: [{ index: 0, turn: 1, text: '这一问的回答' }],
                streaming: null,
                pendingTurn: null,
                complete: true
              })
            : pageModel({ turns: ['更早的一条'], answers: [], streaming: null, pendingTurn: null })
        })
      }),
      submit: () => {
        rendered = true
        return {
          ok: true as const,
          value: { questionFingerprint: '', questionText: '这一问', conversationKey: 'conv' }
        }
      }
    },
    { ...baseSettings, 'bridge.liveWrites': true, 'wait.deadlineMs': 300, 'wait.pollMs': 20 },
    [refusedTurn('gt-62-fixture', '这一问')]
  )
  const first = await worker.request('group.retry', { member: 'hark' })
  assert.equal(first.ok, true)
  assert.equal(first.ok === true ? first.claimed : false, true)
  // The claim is synchronous; the job it starts is not.
  const afterRun = await settle(worker)
  assert.equal(seen.submits, 1)
  const row = afterRun.turns[0].members.find((entry: any) => entry.member === 'hark') as any
  assert.equal(row.state, 'complete')
  assert.equal(row.replyText, '这一问的回答')
  const second = await worker.request('group.retry', { member: 'hark' })
  assert.equal(second.ok, false)
  assert.equal(second.ok === false ? second.code : '', 'not_pre_write_refusal')
  assert.equal(seen.submits, 1)
  await worker.deactivate()
})

test('页面上已经有这条提问时，补发直接拒绝，绝不重发', async () => {
  const { worker, seen } = await mountWith(
    {
      read: () => ({
        ok: true as const,
        value: readValue({ model: pageModel({ turns: ['上一问', '这一问'], answers: [] }) })
      })
    },
    { ...baseSettings, 'bridge.liveWrites': true },
    [refusedTurn('gt-63-fixture', '这一问')]
  )
  const answer = await worker.request('group.retry', { member: 'hark' })
  assert.equal(answer.ok, false)
  assert.equal(answer.ok === false ? answer.code : '', 'already_delivered')
  assert.equal(seen.submits, 0)
  await worker.deactivate()
})

/** A newest turn whose one row was delivered but has no answer of its own. */
function deliveredUnanswered(id: string, body: string, member: 'hark' = 'hark', at = 1797000000000) {
  return {
    id,
    createdAt: at,
    raw: body,
    body,
    targets: [member],
    key: id,
    members: [
      {
        member,
        state: 'error',
        reason: 'delivered_no_answer',
        replyText: null,
        errorCode: 'delivered_no_answer',
        errorMessage: '已送达，页面没有给出回答',
        anchor: null,
        pageId: 'page-1',
        reads: 3,
        stableReads: 0,
        updatedAt: at
      }
    ]
  }
}

test('网页补录：把操作者指到的那一条页面回复单独记在行上，不改归属、不发送', async () => {
  const { worker, seen } = await mountWith(
    {
      read: () => ({
        ok: true as const,
        value: readValue({
          model: pageModel({
            turns: ['上一问', '这一问', '用户后来的追问'],
            answers: [
              { index: 0, turn: 1, text: '中断说明' },
              { index: 1, turn: 2, text: 'SUPPLEMENT-LINE-1' }
            ]
          })
        })
      })
    },
    { ...baseSettings, 'bridge.liveWrites': true },
    [deliveredUnanswered('gt-50-fixture', '这一问')]
  )
  const first = await worker.request('group.supplement', { member: 'hark', answerIndex: 1 })
  assert.equal(first.ok, true)
  assert.equal(first.ok === true ? first.already : true, false)
  assert.equal(first.ok === true ? first.text : '', 'SUPPLEMENT-LINE-1')
  const row = first.ok ? first.state.turns[0].members.find((entry: any) => entry.member === 'hark') as any : null
  // Attribution untouched: still delivered-without-answer, no answer text on the row.
  assert.equal(row.state, 'error')
  assert.equal(row.errorCode, 'delivered_no_answer')
  assert.equal(row.replyText, null)
  assert.equal(row.supplement.text, 'SUPPLEMENT-LINE-1')
  assert.equal(/网页补录/.test(row.supplement.source), true)
  // The same bubble is never added twice.
  const again = await worker.request('group.supplement', { member: 'hark', answerIndex: 1 })
  assert.equal(again.ok, true)
  assert.equal(again.ok === true ? again.already : false, true)
  assert.equal(seen.submits, 0)
  await worker.deactivate()
})

test('网页补录只接受操作者指出的页面位置：越界或排在我们提问之前都拒绝', async () => {
  const { worker, seen } = await mountWith(
    {
      read: () => ({
        ok: true as const,
        value: readValue({
          model: pageModel({
            turns: ['上一问', '这一问'],
            answers: [{ index: 0, turn: 0, text: '上一问的回答' }]
          })
        })
      })
    },
    { ...baseSettings, 'bridge.liveWrites': true },
    [deliveredUnanswered('gt-51-fixture', '这一问')]
  )
  const outOfRange = await worker.request('group.supplement', { member: 'hark', answerIndex: 3 })
  assert.equal(outOfRange.ok, false)
  assert.equal(outOfRange.ok === false ? outOfRange.code : '', 'answer_index_out_of_range')
  const beforeOwn = await worker.request('group.supplement', { member: 'hark', answerIndex: 0 })
  assert.equal(beforeOwn.ok, false)
  assert.equal(beforeOwn.ok === false ? beforeOwn.code : '', 'answer_before_own_turn')
  assert.equal(seen.submits, 0)
  await worker.deactivate()
})

test('网页补录不会碰已完成的行', async () => {
  const { worker } = await mountWith(
    {
      read: () => ({
        ok: true as const,
        value: readValue({ model: pageModel({ turns: ['这一问'], answers: [{ index: 0, turn: 0, text: '回答' }] }) })
      })
    },
    { ...baseSettings, 'bridge.liveWrites': true },
    [
      {
        id: 'gt-52-fixture',
        createdAt: 1797000000000,
        raw: '这一问',
        body: '这一问',
        targets: ['hark'],
        key: 'gt-52-fixture',
        members: [
          {
            member: 'hark',
            state: 'complete',
            reason: 'page_signal_same_turn',
            replyText: '回答',
            errorCode: null,
            errorMessage: null,
            anchor: null,
            pageId: 'page-1',
            reads: 1,
            stableReads: 1,
            updatedAt: 1797000000000
          }
        ]
      }
    ]
  )
  const answer = await worker.request('group.supplement', { member: 'hark', answerIndex: 0 })
  assert.equal(answer.ok, false)
  assert.equal(answer.ok === false ? answer.code : '', 'not_delivered_unanswered')
  await worker.deactivate()
})
