// What a restart does to a member that was still waiting: prove it read-only or
// say plainly that it was interrupted. Never leave it waiting, never resubmit.
import { assert, test } from 'orca/testing'
import type { BridgeResult, MemberRead, MemberTarget } from './bridge'
import type { Anchor, GroupTurn, PageModel } from './model'
import { normalize, questionFingerprint } from './completion'
import { recoverInterrupted } from './recover'
import { createTurn } from './store'

const target: MemberTarget = {
  member: 'muse',
  label: 'Muse网页',
  urlPrefix: 'https://muse.ai/thread/',
  hosts: ['muse.ai']
}

const QUESTION = '问题'
const anchor: Anchor = {
  questionFingerprint: questionFingerprint(QUESTION),
  questionText: normalize(QUESTION),
  conversationKey: 'conv'
}

function pageModel(overrides: Partial<PageModel> = {}): PageModel {
  return {
    pageId: 'page-1',
    url: 'https://muse.ai/thread/x',
    conversationKey: 'conv',
    turns: ['上一轮的问题', QUESTION],
    answers: [{ index: 0, turn: 0, text: '旧回答' }],
    streaming: null,
    complete: null,
    pendingTurn: null,
    composerText: '',
    deliveryError: null,
    ...overrides
  }
}

function readValue(model: PageModel | null): BridgeResult<MemberRead> {
  return {
    ok: true,
    value: {
      member: 'muse',
      bound: true,
      conversationAnchor: null,
      conversationAnchorKind: null,
      detail: '读取完成',
      pageId: 'page-1',
      url: 'https://muse.ai/thread/x',
      conversationKey: 'conv',
      draft: false,
      model
    }
  }
}

function liveTurn(state: 'queued' | 'waiting' | 'submitting', withAnchor = true): GroupTurn {
  const turn = createTurn({ seq: 1, now: 1000, raw: '@Muse 问题', body: '问题', targets: ['muse'] })
  turn.members = turn.members.map((row) => ({
    ...row,
    state,
    pageId: withAnchor ? 'page-1' : null,
    anchor: withAnchor ? anchor : null,
    reads: 3
  }))
  return turn
}

const deps = (model: PageModel | null) => ({
  targetFor: () => target,
  read: async () => readValue(model),
  settleReads: 1,
  now: () => 5000
})

test('一次重启后仍标着 waiting 的成员会被核对：能证明完成就完成', async () => {
  const turns = [liveTurn('waiting')]
  const { turns: next, report } = await recoverInterrupted(turns, deps(pageModel({
    // The page now shows an answer that was NOT in the baseline: it is ours.
    turns: ['上一轮的问题', QUESTION],
    answers: [{ index: 0, turn: 0, text: '旧回答' }, { index: 1, turn: 1, text: '重载后的回答' }],
    complete: true
  })))
  assert.equal(report.checked, 1)
  assert.equal(report.completed, 1)
  assert.equal(next[0].members[0].state, 'complete')
  assert.equal(next[0].members[0].replyText, '重载后的回答')
  assert.equal(next[0].members[0].reason, 'page_signal_same_turn_recovered')
})

test('证明不了就如实标成中断，绝不继续挂 waiting', async () => {
  const turns = [liveTurn('waiting')]
  const { turns: next, report } = await recoverInterrupted(turns, deps(pageModel()))
  assert.equal(report.interrupted, 1)
  const row = next[0].members[0]
  assert.equal(row.state, 'error')
  assert.equal(row.errorCode, 'interrupted_by_reload')
  assert.equal(row.replyText, null)
  assert.equal(row.reason, 'interrupted_by_reload')
  assert.equal((row.errorMessage ?? '').includes('没有重发'), true)
})

test('没有锚点的进行中成员也标中断', async () => {
  const turns = [liveTurn('queued', false)]
  const { turns: next } = await recoverInterrupted(turns, deps(pageModel()))
  assert.equal(next[0].members[0].errorCode, 'interrupted_by_reload')
})

test('读取失败同样是中断，不是完成', async () => {
  const turns = [liveTurn('submitting')]
  const { turns: next } = await recoverInterrupted(turns, {
    targetFor: () => target,
    read: async () => ({ ok: false, code: 'tab_not_bound', message: '没绑定' }),
    settleReads: 1,
    now: () => 5000
  })
  assert.equal(next[0].members[0].state, 'error')
  assert.equal(next[0].members[0].replyText, null)
})

test('已经结束的成员一个字节都不动', async () => {
  const done = liveTurn('waiting')
  done.members = done.members.map((row) => ({ ...row, state: 'complete', replyText: '早就完成' }))
  const { turns: next, report } = await recoverInterrupted([done], deps(pageModel()))
  assert.equal(report.checked, 0)
  assert.equal(next[0].members[0].replyText, '早就完成')
})

test('只核对，不重发：恢复过程里没有任何提交动作', async () => {
  let reads = 0
  const turns = [liveTurn('waiting')]
  await recoverInterrupted(turns, {
    targetFor: () => target,
    read: async () => {
      reads += 1
      return readValue(pageModel())
    },
    settleReads: 1,
    now: () => 5000
  })
  assert.equal(reads, 1)
})
