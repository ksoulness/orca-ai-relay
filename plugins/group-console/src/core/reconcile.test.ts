// The read-only recovery rule: what one read of a member's page proves about a
// submit whose delivery could not be confirmed inside the write segment.
import { assert, test } from 'orca/testing'
import type { PageModel } from './model'
import { reconcileDeliveredTurn } from './reconcile'

function pageModel(overrides: Partial<PageModel> = {}): PageModel {
  return {
    pageId: 'page-1',
    url: 'https://hark.com/chat',
    conversationKey: 'conv',
    turns: ['旧问题', '我们要问的这句'],
    answers: [{ index: 0, turn: 0, text: '旧回答' }],
    streaming: null,
    complete: null,
    pendingTurn: null,
    composerText: '',
    deliveryError: null,
    ...overrides
  }
}

test('newest unique turn plus its own paired answer is proved complete', () => {
  const outcome = reconcileDeliveredTurn({
    model: pageModel({
      answers: [
        { index: 0, turn: 0, text: '旧回答' },
        { index: 1, turn: 1, text: 'ALPHA-1 / ALPHA-2 / ALPHA-3' }
      ],
      complete: true
    }),
    body: '我们要问的这句'
  })
  assert.equal(outcome.kind, 'complete')
  assert.equal(outcome.kind === 'complete' ? outcome.reason : '', 'reconciled_same_turn')
  assert.equal(outcome.kind === 'complete' ? outcome.text : '', 'ALPHA-1 / ALPHA-2 / ALPHA-3')
})

test('a delivered turn the page has not answered stays delivered without an answer', () => {
  const outcome = reconcileDeliveredTurn({ model: pageModel(), body: '我们要问的这句' })
  assert.equal(outcome.kind, 'delivered_no_answer')
  assert.equal(outcome.reason, 'delivered_no_answer')
})

test('an answer still streaming is not called finished', () => {
  const outcome = reconcileDeliveredTurn({
    model: pageModel({
      answers: [
        { index: 0, turn: 0, text: '旧回答' },
        { index: 1, turn: 1, text: 'ALPHA-1' }
      ],
      streaming: true
    }),
    body: '我们要问的这句'
  })
  assert.equal(outcome.kind, 'delivered_no_answer')
  assert.equal(outcome.reason, 'answer_still_generating')
})

test('a page that moved past our turn is never back-filled', () => {
  // Our turn even has an answer of its own here, but the page has moved on: no text
  // may be attributed to it, and the row stays unproven.
  const outcome = reconcileDeliveredTurn({
    model: pageModel({
      turns: ['旧问题', '我们要问的这句', '更晚的一条'],
      answers: [
        { index: 0, turn: 0, text: '旧回答' },
        { index: 1, turn: 1, text: '这其实是我们的回答' }
      ]
    }),
    body: '我们要问的这句'
  })
  assert.equal(outcome.kind, 'unproven')
  assert.equal(outcome.reason, 'turn_advanced_without_answer')
})

test('a page that moved on and never answered our turn says exactly that', () => {
  const outcome = reconcileDeliveredTurn({
    model: pageModel({
      turns: ['旧问题', '我们要问的这句', '更晚的一条'],
      answers: [{ index: 0, turn: 0, text: '旧回答' }]
    }),
    body: '我们要问的这句'
  })
  assert.equal(outcome.kind, 'delivered_no_answer')
  assert.equal(outcome.reason, 'delivered_no_answer')
})

test('a page that moved on while still generating says delivered-still-generating', () => {
  const outcome = reconcileDeliveredTurn({
    model: pageModel({
      turns: ['旧问题', '我们要问的这句', '更晚的一条'],
      answers: [{ index: 0, turn: 0, text: '旧回答' }],
      streaming: true
    }),
    body: '我们要问的这句'
  })
  assert.equal(outcome.kind, 'delivered_no_answer')
  assert.equal(outcome.reason, 'answer_still_generating')
})

test('a hand re-sent row is judged on fresh evidence only', () => {
  // The same page that would be ambiguous for a normal row: our turn is newest, it has
  // answers, and the question before it never got one. The re-sent row carries the
  // clean baseline from claim time, so a NEW answer may complete it...
  const model = pageModel({
    turns: ['FIXTURE-QUESTION-1', '我们要问的这句'],
    // The earlier question never got an answer of its own - that is what makes the
    // same page ambiguous for an ordinary row.
    answers: [{ index: 0, turn: 1, text: '这一问的新回答' }],
    complete: true
  })
  const retried = reconcileDeliveredTurn({
    model,
    body: '我们要问的这句',
    earlierUnanswered: 'FIXTURE-QUESTION-1',
    retryBaseline: { turns: 1, answers: 0 }
  })
  assert.equal(retried.kind, 'complete')
  assert.equal(retried.kind === 'complete' ? retried.text : '', '这一问的新回答')
  // ...while the very same page stays ambiguous for a row that was not re-sent.
  const normal = reconcileDeliveredTurn({
    model,
    body: '我们要问的这句',
    earlierUnanswered: 'FIXTURE-QUESTION-1'
  })
  assert.equal(normal.kind, 'ambiguous')
})

test('a hand re-sent row never claims a bubble that already existed at claim time', () => {
  const outcome = reconcileDeliveredTurn({
    model: pageModel({
      turns: ['FIXTURE-QUESTION-1', '我们要问的这句'],
      answers: [
        { index: 0, turn: 0, text: '旧回答' },
        { index: 1, turn: 1, text: '这一问的新回答' }
      ],
      complete: true
    }),
    body: '我们要问的这句',
    retryBaseline: { turns: 1, answers: 2 }
  })
  assert.equal(outcome.kind, 'delivered_no_answer')
  assert.equal(outcome.reason, 'delivered_no_answer')
})

test('two identical rendered turns stay ambiguous', () => {
  const outcome = reconcileDeliveredTurn({
    model: pageModel({ turns: ['我们要问的这句', '我们要问的这句'] }),
    body: '我们要问的这句'
  })
  assert.equal(outcome.kind, 'unproven')
  assert.equal(outcome.reason, 'own_turn_ambiguous')
})

test('an answer that only echoes our question is not an answer', () => {
  const outcome = reconcileDeliveredTurn({
    model: pageModel({ answers: [{ index: 0, turn: 1, text: '我们要问的这句' }], complete: true }),
    body: '我们要问的这句'
  })
  assert.equal(outcome.kind, 'delivered_no_answer')
})

test('a page that never rendered our turn proves nothing', () => {
  const outcome = reconcileDeliveredTurn({
    model: pageModel({ turns: ['旧问题'] }),
    body: '我们要问的这句'
  })
  assert.equal(outcome.kind, 'unproven')
  assert.equal(outcome.reason, 'own_turn_not_rendered')
})

test("the page's own delivery alert outranks any answer", () => {
  const outcome = reconcileDeliveredTurn({
    model: pageModel({
      answers: [{ index: 0, turn: 1, text: '回答' }],
      complete: true,
      deliveryError: '未确认送达'
    }),
    body: '我们要问的这句'
  })
  assert.equal(outcome.kind, 'unproven')
  assert.equal(outcome.reason, 'delivery_not_confirmed')
})

test('an unanswered earlier question right before ours makes the attribution unprovable', () => {
  // The live Dot case: two of our questions back to back, the earlier one never
  // answered, and the page only pairs answers by order - so a bubble rendered after
  // our newest turn may be answering the earlier question.
  const outcome = reconcileDeliveredTurn({
    model: pageModel({
      turns: ['更早的一条', 'FIXTURE-QUESTION-1', 'FIXTURE-QUESTION-2'],
      answers: [
        { index: 0, turn: 0, text: '更早的回答' },
        { index: 1, turn: 2, text: '晚上好！' },
        { index: 2, turn: 2, text: 'ALPHA-1 / ALPHA-2 / ALPHA-3' },
        { index: 3, turn: 2, text: 'SUPPLEMENT-LINE-2' }
      ],
      complete: true
    }),
    body: 'FIXTURE-QUESTION-2',
    earlierUnanswered: 'FIXTURE-QUESTION-1'
  })
  assert.equal(outcome.kind, 'ambiguous')
  assert.equal(outcome.reason, 'attribution_ambiguous')
})

test('once that earlier question is answered, the later one is attributable again', () => {
  const outcome = reconcileDeliveredTurn({
    model: pageModel({
      turns: ['FIXTURE-QUESTION-1', 'FIXTURE-QUESTION-2'],
      answers: [
        { index: 0, turn: 0, text: 'ALPHA-1 / ALPHA-2 / ALPHA-3' },
        { index: 1, turn: 1, text: 'GREETING / SUPPLEMENT-LINE-2' }
      ],
      complete: true
    }),
    body: 'FIXTURE-QUESTION-2',
    earlierUnanswered: null
  })
  assert.equal(outcome.kind, 'complete')
  assert.equal(outcome.reason, 'reconciled_same_turn')
})
