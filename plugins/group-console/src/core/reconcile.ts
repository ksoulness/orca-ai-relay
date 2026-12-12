// A read-only recovery of a submit whose delivery the write segment could not
// prove in time.
//
// The write segment clicks exactly once and then waits, bounded, for our own user
// turn to render. When the composer emptied but the turn had not rendered yet, the
// honest state is "possible delivery, not proven" - not "failed". This module
// decides, from ONE read of the page, what that page proves now:
//
//   * `complete`             our question is the newest rendered user turn, it is
//                            exactly one match, and the page paired a finished,
//                            non-empty answer with it;
//   * `delivered_no_answer`  the same, but the page has no answer for it yet (it
//                            may still be generating) - delivery is proven, the
//                            answer is not;
//   * `ambiguous`            delivery is proven, but WHICH answer belongs to it is
//                            not: our own previous question on this page still sits
//                            unanswered right before ours, so a bubble rendered
//                            after us may well be answering that one, and sequence
//                            order is the only attribution this page offers;
//   * `unproven`             anything else, including a page that has moved on to a
//                            later turn: an older turn is never back-filled and no
//                            answer is borrowed from anyone else.
//
// Nothing here writes: no fill, no click, no keypress, no resend.
import { locateOwnTurn, normalize, ownTurnAnswers, questionFingerprint } from './completion'
import type { Anchor, PageModel } from './model'

export type ReconcileOutcome =
  | { kind: 'complete'; reason: string; text: string }
  | { kind: 'delivered_no_answer'; reason: string }
  | { kind: 'ambiguous'; reason: string }
  | { kind: 'unproven'; reason: string }

export type ReconcileInput = {
  model: PageModel
  /** Exactly what we sent for this turn. */
  body: string
  conversationKey?: string | null
  /**
   * Our own previous question on this same page, when its own row never completed.
   * If it is still rendered immediately before ours and was never answered, order
   * alone cannot say which bubble answers which question.
   */
  earlierUnanswered?: string | null
  /**
   * The clean baseline captured when THIS row was re-sent once by hand. Only such a
   * row may be judged on fresh evidence while a neighbour's attribution stays
   * unprovable; every other row keeps the strict rule.
   */
  retryBaseline?: { turns: number; answers: number } | null
}

export function anchorOf(body: string, conversationKey: string | null = null): Anchor {
  return {
    questionFingerprint: questionFingerprint(body),
    questionText: normalize(body),
    conversationKey
  }
}

/**
 * May another question be dispatched to this page RIGHT NOW?
 *
 * The only thing that may block a fresh dispatch is a page that says it is working
 * on something at this moment - its own generating signal, or its own pending-turn
 * signal. A historical attribution this plugin could not prove is a fact about one
 * recorded answer, not a lock on the tab: once the page is stably idle (and its
 * earlier progress is visible), the next question gets its own exact user turn and
 * its own new evidence.
 */
export function dispatchGate(model: PageModel | null): { blocked: boolean; reason: string } {
  if (!model) return { blocked: false, reason: 'page_model_unavailable' }
  if (model.streaming === true) return { blocked: true, reason: 'page_still_generating' }
  if (model.pendingTurn === true) return { blocked: true, reason: 'page_turn_pending' }
  return { blocked: false, reason: 'page_idle' }
}

/** Is a still-unanswered earlier question of ours sitting right before our turn? */
function unansweredNeighbour(model: PageModel, ourText: string, earlierUnanswered: string | null | undefined): boolean {
  if (!earlierUnanswered) return false
  const earlier = normalize(earlierUnanswered)
  if (earlier === '' || earlier === ourText) return false
  const turns = (Array.isArray(model.turns) ? model.turns : []).map(normalize)
  const ours = turns.indexOf(ourText)
  if (ours <= 0) return false
  if (turns[ours - 1] !== earlier) return false
  // The earlier question itself carries no answer of its own.
  return !model.answers.some((answer) => answer.turn === ours - 1 && answer.text.trim() !== '')
}

export function reconcileDeliveredTurn(input: ReconcileInput): ReconcileOutcome {
  const { model, body } = input
  const anchor = anchorOf(body, input.conversationKey ?? null)
  if (
    anchor.conversationKey &&
    model.conversationKey &&
    anchor.conversationKey !== model.conversationKey
  ) {
    return { kind: 'unproven', reason: 'conversation_changed' }
  }
  const located = locateOwnTurn(model, anchor)
  const generating =
    model.streaming === true || model.pendingTurn === true || model.complete === false
  // Newest-unique only. `superseded` is the case that forbids back-filling an older
  // turn: the page has moved on, so nothing may be attributed to it.
  if (located.kind === 'absent') return { kind: 'unproven', reason: 'own_turn_not_rendered' }
  if (located.kind === 'ambiguous') return { kind: 'unproven', reason: 'own_turn_ambiguous' }
  if (located.kind === 'superseded') {
    // The conversation advanced: NO answer may ever be attributed to our turn from
    // here on. What stays readable is whether our own turn got anything of its own,
    // and whether the page is still working - so "delivered, still generating" and
    // "delivered, no answer" can be told apart without borrowing anything.
    const own = model.answers.filter(
      (answer) => answer.turn === located.index && answer.text.trim() !== ''
    )
    if (own.length === 0 && generating) {
      return { kind: 'delivered_no_answer', reason: 'answer_still_generating' }
    }
    if (own.length === 0) return { kind: 'delivered_no_answer', reason: 'delivered_no_answer' }
    return { kind: 'unproven', reason: 'turn_advanced_without_answer' }
  }
  if (model.deliveryError !== null && model.deliveryError.trim() !== '') {
    return { kind: 'unproven', reason: 'delivery_not_confirmed' }
  }

  const submitted = anchor.questionText
  const answers = ownTurnAnswers(model, anchor)
    .map((answer) => answer.text.trim())
    .filter((text) => text !== '' && normalize(text) !== submitted)

  // A hand re-sent row is judged on FRESH evidence only: the page must show more
  // answers than it did at claim time. Nothing that already existed can be claimed.
  const baseline = input.retryBaseline ?? null
  if (baseline && model.answers.length <= baseline.answers) {
    return { kind: 'delivered_no_answer', reason: 'delivered_no_answer' }
  }
  // Delivery is proven either way from here on; only the attribution can still fail.
  if (!baseline && unansweredNeighbour(model, submitted, input.earlierUnanswered)) {
    return { kind: 'ambiguous', reason: 'attribution_ambiguous' }
  }
  // The page's own word outranks a missing or partial answer: it is still working.
  if (generating) {
    return { kind: 'delivered_no_answer', reason: 'answer_still_generating' }
  }
  if (answers.length === 0) return { kind: 'delivered_no_answer', reason: 'delivered_no_answer' }
  return { kind: 'complete', reason: 'reconciled_same_turn', text: answers.join('\n\n') }
}
