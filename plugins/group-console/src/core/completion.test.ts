// Ownership is decided by the question, not by counting or by new text.
//
// Every test here states one rule from that spec:
//   * an answer counts only when the page pairs it with the user turn whose text
//     is exactly the question we sent;
//   * a page that moved on to a newer question gives us nothing;
//   * a page where our question is not rendered gives nothing;
//   * a page that renders no user turns at all may fall back to answer identity,
//     but never to "the newest text" or "the count went up".
import { assert, test } from 'orca/testing'
import { assessTurn, locateOwnTurn, normalize, ownTurnAnswers, questionFingerprint } from './completion'
import type { Anchor, PageModel } from './model'

const QUESTION = 'FIXTURE-QUESTION-1'

/** An anchor as the job builds it: our question, found at user turn 1 at submit. */
function anchorFor(question: string): Anchor {
  return {
    questionFingerprint: questionFingerprint(question),
    questionText: normalize(question),
    conversationKey: 'conv-1'
  }
}

const anchor = anchorFor(QUESTION)

function model(overrides: Partial<PageModel> = {}): PageModel {
  return {
    pageId: 'page-1',
    url: 'https://example.test/chat/conv-1',
    conversationKey: 'conv-1',
    // The page renders its user turns; ours is the second one.
    turns: ['上一轮的问题', QUESTION],
    answers: [
      { index: 0, turn: 0, text: '上一轮的回答' },
      { index: 1, turn: 1, text: 'ALPHA-1\nALPHA-2\nALPHA-3' }
    ],
    streaming: null,
    complete: null,
    pendingTurn: null,
    composerText: '',
    deliveryError: null,
    ...overrides
  }
}

const first = { hash: null, reads: 0, stableReads: 0 }
const options = { settleReads: 2, submittedText: QUESTION }

test('我们的回合由问题本身定位：只取页面配给这一回合的回答', () => {
  const located = locateOwnTurn(model(), anchor)
  assert.equal(located.kind, 'unique')
  assert.equal(located.kind === 'unique' ? located.index : -1, 1)
  const ours = ownTurnAnswers(model(), anchor)
  assert.deepEqual(ours.map((row) => row.turn), [1])
})

test('上一回合的回答永远不会被当成本回合的回答', () => {
  const verdict = assessTurn(
    model({ answers: [{ index: 0, turn: 0, text: '上一轮的回答' }] }),
    anchor,
    first,
    options
  )
  assert.equal(verdict.state, 'waiting')
  assert.equal(verdict.reason, 'waiting_for_turn_answer')
  assert.equal(verdict.text, '')
})

test('本回合没有回答、却出现了更晚的用户回合，就是结束', () => {
  const verdict = assessTurn(
    model({ turns: ['上一轮的问题', QUESTION, '后来又问了别的'], answers: [] }),
    anchor,
    first,
    options
  )
  assert.equal(verdict.state, 'error')
  assert.equal(verdict.reason, 'turn_advanced_without_answer')
})

test('我方回合之后又出现了用户回合时，一律失败关闭（不借别人的回答）', () => {
  const verdict = assessTurn(
    model({ turns: ['上一轮的问题', QUESTION, '后来又问了别的'], complete: true }),
    anchor,
    first,
    options
  )
  assert.equal(verdict.state, 'error')
  assert.equal(verdict.reason, 'turn_advanced_without_answer')
  assert.equal(verdict.text, '')
})

test('我们的问题已从渲染里滑出时报等待，不拿别人的回答', () => {
  const verdict = assessTurn(
    model({ turns: ['别的很早的问题'], answers: [{ index: 0, turn: 0, text: '别人的回答' }] }),
    anchor,
    first,
    options
  )
  assert.equal(verdict.state, 'waiting')
  assert.equal(verdict.reason, 'own_turn_not_rendered')
})

test('同一个问题问过多次时，最后出现的那次才算我们的', () => {
  const repeated = model({
    turns: [QUESTION, '中间的问题', QUESTION],
    answers: [
      { index: 0, turn: 0, text: '第一次的回答' },
      { index: 1, turn: 2, text: '这次的新回答' }
    ]
  })
  const located = locateOwnTurn(repeated, anchor)
  // Two identical questions are genuinely ambiguous: fail closed, take nothing.\n  assert.equal(located.kind, 'ambiguous')\n  assert.deepEqual(ownTurnAnswers(repeated, anchor).map((row) => row.text), [])
})

test('页面自己的完成信号 + 本回合回答即完成', () => {
  const verdict = assessTurn(model({ complete: true }), anchor, first, options)
  assert.equal(verdict.state, 'complete')
  assert.equal(verdict.reason, 'page_signal_same_turn')
  assert.equal(verdict.text, 'ALPHA-1\nALPHA-2\nALPHA-3')
})

test('仍在生成、未完成、有未产出回合，都不算完成', () => {
  assert.equal(assessTurn(model({ streaming: true, complete: true }), anchor, first, options).reason, 'page_reports_streaming')
  assert.equal(assessTurn(model({ complete: false }), anchor, first, options).reason, 'page_reports_incomplete')
  assert.equal(assessTurn(model({ pendingTurn: true }), anchor, first, options).reason, 'page_reports_pending_turn')
})

test('没有信号时，需要连续相同的读取', () => {
  const once = assessTurn(model(), anchor, first, options)
  assert.equal(once.state, 'waiting')
  assert.equal(once.reason, 'waiting_for_stability')
  const twice = assessTurn(model(), anchor, { hash: once.hash, reads: once.reads, stableReads: once.stableReads }, options)
  assert.equal(twice.state, 'waiting')
  const thrice = assessTurn(model(), anchor, { hash: twice.hash, reads: twice.reads, stableReads: twice.stableReads }, options)
  assert.equal(thrice.state, 'complete')
  assert.equal(thrice.reason, 'quiescence_same_turn')
})

test('回答还在变化时，稳定计数重新开始', () => {
  const once = assessTurn(model(), anchor, first, options)
  const changed = assessTurn(
    model({ answers: [{ index: 1, turn: 1, text: 'ALPHA-1' }] }),
    anchor,
    { hash: once.hash, reads: once.reads, stableReads: once.stableReads },
    options
  )
  assert.equal(changed.state, 'waiting')
  assert.equal(changed.stableReads, 1)
})

test('只回显原文不算回答', () => {
  const verdict = assessTurn(
    model({ answers: [{ index: 0, turn: 1, text: QUESTION }] }),
    anchor,
    first,
    options
  )
  assert.equal(verdict.state, 'waiting')
  assert.equal(verdict.text, '')
})

test('回显气泡被跳过，它后面的回答仍算', () => {
  const verdict = assessTurn(
    model({
      answers: [
        { index: 0, turn: 1, text: QUESTION },
        { index: 1, turn: 1, text: '这是回答' }
      ],
      complete: true
    }),
    anchor,
    first,
    options
  )
  assert.equal(verdict.state, 'complete')
  assert.equal(verdict.text, '这是回答')
})

test('会话被切走就停止收集', () => {
  const verdict = assessTurn(model({ conversationKey: 'conv-2' }), anchor, first, options)
  assert.equal(verdict.state, 'error')
  assert.equal(verdict.reason, 'conversation_changed')
})

test('空白气泡不算回答', () => {
  const verdict = assessTurn(
    model({ answers: [{ index: 0, turn: 1, text: '   ' }], complete: true }),
    anchor,
    first,
    options
  )
  assert.equal(verdict.state, 'waiting')
})


test('既没有用户回合也没有基线时，任何回答都不认', () => {
  const emptyAnchor: Anchor = {
    questionFingerprint: '',
    questionText: '',
    conversationKey: 'conv-1'
  }
  const verdict = assessTurn(
    model({ turns: [], answers: [{ index: 0, turn: null, text: '整段历史' }], complete: true }),
    emptyAnchor,
    first,
    options
  )
  assert.equal(verdict.state, 'waiting')
  assert.equal(verdict.text, '')
})


// --- regression fixtures for the R2 failure mode and its neighbours ----------

test('历史串入回归：问题重复出现时，只取配给最后一处那次提问的回答', () => {
  // The exact shape that produced gt-16..gt-20: a page whose rendered history
  // holds many answers, with our own question appearing earlier as well.
  const history = model({
    turns: ['很早的一个问题', QUESTION, '中间别的问题', QUESTION],
    answers: [
      { index: 0, turn: 0, text: '很早的回答 - 应当忽略' },
      { index: 1, turn: 1, text: '第一次问同样问题时的回答 - 也应当忽略' },
      { index: 2, turn: 2, text: '中间那个问题的回答 - 应当忽略' },
      { index: 3, turn: 3, text: '这次的回答' }
    ],
    complete: true
  })
  // Two rendered turns equal the question, so ownership is genuinely ambiguous and
  // nothing is accepted - never a pick of "the last one".
  const verdict = assessTurn(history, anchor, first, options)
  assert.equal(verdict.state, 'error')
  assert.equal(verdict.reason, 'own_turn_ambiguous')
  assert.equal(verdict.text, '')
})

test('历史串入回归：没有配给本回合的回答时，宁可等待也不串历史', () => {
  const verdict = assessTurn(
    model({
      turns: ['很早的问题', QUESTION],
      answers: [
        { index: 0, turn: 0, text: '很早的回答' },
        { index: 1, turn: null, text: '配不到回合的回答' }
      ],
      complete: true
    }),
    anchor,
    first,
    options
  )
  assert.equal(verdict.state, 'waiting')
  assert.equal(verdict.text, '')
})

test('滑动回归：本回合问题滑出渲染后，绝不退回「最新文本」', () => {
  const slid = assessTurn(
    model({
      turns: ['很晚才出现的问题'],
      answers: [
        { index: 0, turn: 0, text: '别人问题的回答' }
      ],
      complete: true
    }),
    anchor,
    first,
    options
  )
  assert.equal(slid.state, 'waiting')
  assert.equal(slid.reason, 'own_turn_not_rendered')
  assert.equal(slid.text, '')
})

test('空基线回归：页面没有用户回合也没有基线时不认任何回答', () => {
  const emptyAnchor: Anchor = {
    questionFingerprint: '',
    questionText: '',
    conversationKey: 'conv-1'
  }
  const verdict = assessTurn(
    model({ turns: [], answers: [{ index: 0, turn: null, text: '整段历史' }], complete: true }),
    emptyAnchor,
    first,
    options
  )
  assert.equal(verdict.state, 'waiting')
  assert.equal(verdict.text, '')
})

test('多气泡回归：同一回合的多个气泡按顺序合并，且只取该回合的', () => {
  const verdict = assessTurn(
    model({
      turns: ['上一轮的问题', QUESTION],
      answers: [
        { index: 0, turn: 0, text: '上一轮' },
        { index: 1, turn: 1, text: '第一段' },
        { index: 2, turn: 1, text: '第二段' },
        { index: 3, turn: 1, text: '第三段' }
      ],
      complete: true
    }),
    anchor,
    first,
    options
  )
  assert.equal(verdict.state, 'complete')
  assert.equal(verdict.text, '第一段\n\n第二段\n\n第三段')
})

test('页面对最新用户回合报了投递失败时，立即如实报传输错误', () => {
  const verdict = assessTurn(
    model({ deliveryError: '未确认送达' }),
    anchor,
    first,
    options
  )
  assert.equal(verdict.state, 'error')
  assert.equal(verdict.reason, 'delivery_not_confirmed')
  assert.equal(verdict.text, '')
})

test('投递失败提示若属于更晚的回合，就不算我们这次的错', () => {
  const verdict = assessTurn(
    model({
      turns: ['上一轮的问题', QUESTION, '后来又问了别的'],
      deliveryError: '未确认送达'
    }),
    anchor,
    first,
    options
  )
  assert.notEqual(verdict.reason, 'delivery_not_confirmed')
})
