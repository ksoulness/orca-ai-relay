import { assert, test } from 'orca/testing'
import type { BridgeResult, MemberRead, MemberTarget } from './bridge'
import type { Anchor, PageModel } from './model'
import { runMemberJob, type JobPatch } from './job'

const target: MemberTarget = {
  member: 'hark',
  label: 'Hark',
  urlPrefix: 'https://hark.com/chat',
  hosts: ['hark.com']
}

function read(bound: boolean, model: PageModel | null, overrides: Partial<MemberRead> = {}): BridgeResult<MemberRead> {
  return {
    ok: true,
    value: {
      member: 'hark',
      bound,
      detail: bound ? '已绑定' : '未找到匹配该前缀的标签页',
      pageId: bound ? 'page-1' : null,
      url: bound ? 'https://hark.com/chat' : null,
      conversationKey: 'conv',
      conversationAnchor: null,
      conversationAnchorKind: null,
      draft: false,
      model,
      ...overrides
    }
  }
}

function pageModel(overrides: Partial<PageModel> = {}): PageModel {
  return {
    pageId: 'page-1',
    url: 'https://hark.com/chat',
    conversationKey: 'conv',
    turns: ['上一轮的问题', '这条问题'],
    answers: [{ index: 0, turn: 0, text: '旧回答' }],
    streaming: null,
    complete: null,
    pendingTurn: null,
    composerText: '',
    deliveryError: null,
    ...overrides
  }
}

type Patch = JobPatch
type Recorder = { patches: Patch[]; submits: number }

function makeDeps(options: {
  reads: BridgeResult<MemberRead>[]
  submit?: BridgeResult<Anchor>
  liveWritesEnabled?: boolean
  deadlineMs?: number
}): { deps: Parameters<typeof runMemberJob>[0]; recorder: Recorder } {
  const recorder: Recorder = { patches: [], submits: 0 }
  let index = 0
  let clock = 0
  const deps: Parameters<typeof runMemberJob>[0] = {
    target,
    body: '这条问题',
    bridge: {
      read: async () => {
        const next = options.reads[Math.min(index, options.reads.length - 1)]
        index += 1
        return next
      },
      submit: async () => {
        recorder.submits += 1
        return (
          options.submit ?? {
            ok: true,
            value: { questionFingerprint: '',
    questionText: '',
    userTurnIndex: null, turnIndex: null, answerCount: 1, baseline: [], conversationKey: 'conv' }
          }
        )
      }
    },
    patch: async (patch) => {
      recorder.patches.push(patch)
    },
    now: () => {
      clock += 10
      return clock
    },
    sleep: async () => undefined,
    settleReads: 2,
    pollMs: 1,
    deadlineMs: options.deadlineMs ?? 5000
  }
  return { deps, recorder }
}

test('with live writes off the member is blocked, never complete', async () => {
  const { deps, recorder } = makeDeps({
    reads: [read(true, pageModel())],
    submit: { ok: false, code: 'live_writes_disabled', message: '实写未开启' }
  })
  const outcome = await runMemberJob(deps)
  assert.equal(outcome, 'blocked')
  const last = recorder.patches[recorder.patches.length - 1]
  assert.equal(last.state, 'blocked')
  assert.equal(last.errorCode, 'live_writes_disabled')
  assert.equal(last.replyText, undefined)
})

test('an unsent draft stops the job before anything is typed', async () => {
  const { deps, recorder } = makeDeps({ reads: [read(true, pageModel({ composerText: '没写完的草稿' }))] })
  const outcome = await runMemberJob(deps)
  assert.equal(outcome, 'error')
  assert.equal(recorder.submits, 0)
  assert.equal(recorder.patches[recorder.patches.length - 1].errorCode, 'draft_present')
})

test('a member with no matching tab fails as unbound and submits nothing', async () => {
  const { deps, recorder } = makeDeps({ reads: [read(false, null)] })
  const outcome = await runMemberJob(deps)
  assert.equal(outcome, 'error')
  assert.equal(recorder.submits, 0)
  assert.equal(recorder.patches[recorder.patches.length - 1].errorCode, 'tab_not_bound')
})

test('one submit, then waiting, then complete with the same-turn answer', async () => {
  const { deps, recorder } = makeDeps({
    reads: [
      read(true, pageModel()),
      // A page that renders no user turns: the answer that appears after submit is
      // ours because it is not one of the answers that already existed.
      read(true, pageModel({ answers: [{ index: 0, turn: 0, text: '旧回答' }, { index: 1, turn: 1, text: '写到一半' }], streaming: true })),
      read(true, pageModel({ answers: [{ index: 0, turn: 0, text: '旧回答' }, { index: 1, turn: 1, text: '完整的回答' }], complete: true }))
    ]
  })
  const outcome = await runMemberJob(deps)
  assert.equal(outcome, 'complete')
  assert.equal(recorder.submits, 1)
  const states = recorder.patches.map((patch) => patch.state)
  assert.equal(states.includes('submitting'), true)
  assert.equal(states.includes('waiting'), true)
  const last = recorder.patches[recorder.patches.length - 1]
  assert.equal(last.state, 'complete')
  assert.equal(last.replyText, '完整的回答')
  assert.equal(last.reason, 'page_signal_same_turn')
})

test('a page still generating when the cap expires is delivered-still-generating, not a bare deadline', async () => {
  const { deps, recorder } = makeDeps({
    reads: [read(true, pageModel()), read(true, pageModel({ answers: [{ index: 1, turn: 2, text: '半句' }], streaming: true }))],
    deadlineMs: 200
  })
  const outcome = await runMemberJob(deps)
  assert.equal(outcome, 'error')
  const last = recorder.patches[recorder.patches.length - 1]
  assert.equal(last.errorCode, 'answer_still_generating')
  assert.equal(last.replyText, null)
})

test('a page that went quiet without ever answering ends as a plain deadline', async () => {
  const { deps, recorder } = makeDeps({
    reads: [read(true, pageModel()), read(true, pageModel({ answers: [] , streaming: null, pendingTurn: null }))],
    deadlineMs: 200
  })
  const outcome = await runMemberJob(deps)
  assert.equal(outcome, 'error')
  const last = recorder.patches[recorder.patches.length - 1]
  assert.equal(last.errorCode, 'deadline_exceeded')
  assert.equal(last.replyText, null)
})

test('a read failure is reported as it came, with its own code', async () => {
  const { deps, recorder } = makeDeps({
    reads: [read(true, pageModel()), { ok: false, code: 'bridge_no_reply', message: '桥在超时内没有回复' }]
  })
  const outcome = await runMemberJob(deps)
  assert.equal(outcome, 'error')
  assert.equal(recorder.patches[recorder.patches.length - 1].errorCode, 'bridge_no_reply')
})

test('an unproven click is not a failure: the same-turn read decides, with no second click', async () => {
  // The write segment clicked once, saw the composer empty, but could not see our
  // turn inside its window. That is a possible delivery, so the job keeps reading
  // (strict same-turn ownership) instead of reporting a failure and inviting a
  // resend. The click count stays exactly one.
  const { deps, recorder } = makeDeps({
    reads: [
      read(true, pageModel({ turns: ['上一轮的问题'], answers: [{ index: 0, turn: 0, text: '旧回答' }] })),
      read(true, pageModel({ turns: ['上一轮的问题'], answers: [{ index: 0, turn: 0, text: '旧回答' }] })),
      read(
        true,
        pageModel({
          turns: ['上一轮的问题', '这条问题'],
          answers: [
            { index: 0, turn: 0, text: '旧回答' },
            { index: 1, turn: 1, text: '晚到的回答' }
          ],
          complete: true
        })
      )
    ],
    submit: { ok: false, code: 'send_unverified_no_turn', message: '输入框里的正文已不在，但页面上没有出现对应的用户回合' }
  })
  const outcome = await runMemberJob(deps)
  assert.equal(outcome, 'complete')
  assert.equal(recorder.submits, 1)
  const reasons = recorder.patches.map((patch) => patch.reason)
  assert.equal(reasons.includes('awaiting_delivery_proof'), true)
  const last = recorder.patches[recorder.patches.length - 1]
  assert.equal(last.state, 'complete')
  assert.equal(last.replyText, '晚到的回答')
})

test('a click that never proves delivery ends as delivery_unconfirmed, not as a plain deadline', async () => {
  const { deps, recorder } = makeDeps({
    reads: [read(true, pageModel({ turns: [], answers: [] }))],
    submit: { ok: false, code: 'send_unverified_no_turn', message: '输入框里的正文已不在，但页面上没有出现对应的用户回合' },
    deadlineMs: 200
  })
  const outcome = await runMemberJob(deps)
  assert.equal(outcome, 'error')
  assert.equal(recorder.submits, 1)
  const last = recorder.patches[recorder.patches.length - 1]
  assert.equal(last.errorCode, 'delivery_unconfirmed')
  assert.equal(last.replyText, null)
})

test('a page that moved to another conversation stops the job', async () => {
  const { deps, recorder } = makeDeps({
    reads: [read(true, pageModel()), read(true, pageModel({ conversationKey: 'other' }))]
  })
  const outcome = await runMemberJob(deps)
  assert.equal(outcome, 'error')
  assert.equal(recorder.patches[recorder.patches.length - 1].errorCode, 'conversation_changed')
})

test('the job records what already existed, so an old answer is never taken for ours', async () => {
  const reads = [
    // before submit: one old answer already on the page
    read(true, pageModel({ turns: [], answers: [{ index: 0, turn: null, text: '旧回答' }] })),
    // after submit: the old answer is still rendered next to the new one
    read(
      true,
      pageModel({
        turns: ['上一轮的问题', '问题'],
        answers: [
          { index: 0, turn: 0, text: '旧回答' },
          { index: 1, turn: 1, text: '这次的新回答' }
        ],
        complete: true
      })
    )
  ]
  let index = 0
  let clock = 0
  const patches: JobPatch[] = []
  const outcome = await runMemberJob({
    target,
    body: '问题',
    bridge: {
      read: async () => {
        const next = reads[Math.min(index, reads.length - 1)]
        index += 1
        return next
      },
      // The bridge reports no baseline of its own: the job must supply it.
      submit: async () => ({
        ok: true,
        value: { questionFingerprint: '',
    questionText: '',
    userTurnIndex: null, turnIndex: null, answerCount: 1, baseline: [], conversationKey: 'conv' }
      })
    },
    patch: async (patch) => {
      patches.push(patch)
    },
    now: () => (clock += 10),
    sleep: async () => undefined,
    settleReads: 2,
    pollMs: 1,
    deadlineMs: 5000
  })
  assert.equal(outcome, 'complete')
  const last = patches[patches.length - 1]
  assert.equal(last.replyText, '这次的新回答')
})
test('answer pairing given by the page is preserved for object answers', async () => {
  // A page that reports answers as objects plus a parallel answerTurns array (the
  // Muse shape) must still pair them: the bridge keeps that pairing, and here the
  // whole job is run with the answer already paired to our turn.
  const reads = [
    read(true, pageModel({ turns: ['这条问题'], answers: [] })),
    read(
      true,
      pageModel({
        turns: ['这条问题'],
        answers: [{ index: 0, turn: 0, text: '霭云炉\n霭月炉\n霭松炉' }],
        complete: true
      })
    )
  ]
  let index = 0
  let clock = 0
  const patches: JobPatch[] = []
  const outcome = await runMemberJob({
    target,
    body: '这条问题',
    bridge: {
      read: async () => {
        const next = reads[Math.min(index, reads.length - 1)]
        index += 1
        return next
      },
      submit: async () => ({
        ok: true,
        value: { questionFingerprint: '', questionText: '这条问题', conversationKey: 'conv' }
      })
    },
    patch: async (patch) => {
      patches.push(patch)
    },
    now: () => (clock += 10),
    sleep: async () => undefined,
    settleReads: 2,
    pollMs: 1,
    deadlineMs: 5000
  })
  assert.equal(outcome, 'complete')
  assert.equal(patches[patches.length - 1].replyText, '霭云炉\n霭月炉\n霭松炉')
})
