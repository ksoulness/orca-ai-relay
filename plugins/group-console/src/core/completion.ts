// Decides, from one read of a member's tab, whether that member's answer to OUR
// message is finished - truthfully, for any message.
//
// The repo's tracked trial judges an answer by looking for a completion marker it
// planted in the question, which is a test instrument: it cannot work for an
// arbitrary group message. This file uses no marker. It accepts an answer only
// when all of these hold:
//
//   * the answer provably belongs to our own turn, decided by finding the exact
//     question we submitted among the user turns the page renders, and taking the
//     answers paired with THAT turn - never by counting answers, never by matching
//     new text, never by position alone;
//   * there is no later user turn, so a page that moved on is not mistaken for an
//     answer to us;
//   * the page does not report that it is still streaming, still incomplete, or
//     still waiting on a pending turn;
//   * the answer is non-empty, does not merely echo what we sent, and is either
//     covered by the page's own completion signal or has read identically
//     `settleReads` extra times.
//
// Anything else is `waiting` or `error` with the exact reason. It never guesses.
import { fingerprint } from './hash'
import type { Anchor, PageModel } from './model'

export type VerdictState = 'complete' | 'waiting' | 'error'

export type Verdict = {
  state: VerdictState
  reason: string
  /** The joined answer text of our own turn; empty unless the turn produced one. */
  text: string
  hash: string
  reads: number
  stableReads: number
}

export type SettleOptions = {
  /** Identical extra reads required when the page offers no completion signal. */
  settleReads: number
  /** What we sent, so a page that echoes the question is not counted as an answer. */
  submittedText: string
}

type Previous = { hash: string | null; reads: number; stableReads: number }

/** Whitespace-folded text, so a rendered turn matches however the page wraps it. */
export function normalize(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

/** Identity of one question, used to find our own user turn on the page. */
export function questionFingerprint(text: string): string {
  return fingerprint(normalize(text))
}

/**
 * Where our own user turn sits now, or why we cannot say.
 *
 * Ownership is decided by EQUALITY of the folded question text, never by "the
 * last turn containing it": a page may render an older question that merely
 * contains ours, and two identical prompts are genuinely ambiguous. So:
 *
 *   `unique`      exactly one rendered user turn equals our question, and no
 *                 user turn follows it;
 *   `ambiguous`   two or more rendered turns equal it - we cannot tell which is
 *                 ours, so nothing is accepted;
 *   `superseded`  ours was found but a newer user turn exists;
 *   `absent`      our question is not rendered at all.
 *
 * Every outcome other than `unique` fails closed.
 */
export type OwnTurnLocation =
  | { kind: 'unique'; index: number; renderedUserTurns: number }
  | { kind: 'ambiguous'; matches: number; renderedUserTurns: number }
  | { kind: 'superseded'; index: number; renderedUserTurns: number }
  | { kind: 'absent'; renderedUserTurns: number }

export function locateOwnTurn(model: PageModel, anchor: Anchor): OwnTurnLocation {
  const turns = Array.isArray(model.turns) ? model.turns : []
  const renderedUserTurns = turns.length
  const wanted = anchor.questionText
  if (wanted === '') return { kind: 'absent', renderedUserTurns }
  const matches: number[] = []
  for (let index = 0; index < turns.length; index += 1) {
    if (normalize(turns[index]) === wanted) matches.push(index)
  }
  if (matches.length === 0) return { kind: 'absent', renderedUserTurns }
  if (matches.length > 1) return { kind: 'ambiguous', matches: matches.length, renderedUserTurns }
  const index = matches[0]
  if (renderedUserTurns - 1 > index) return { kind: 'superseded', index, renderedUserTurns }
  return { kind: 'unique', index, renderedUserTurns }
}

/** The bubbles that belong to our own turn, in the page's own order. */
export function ownTurnAnswers(model: PageModel, anchor: Anchor): PageModel['answers'] {
  const located = locateOwnTurn(model, anchor)
  if (located.kind !== 'unique') return []
  // Only what the page itself paired with our turn.
  return model.answers.filter((answer) => answer.turn === located.index)
}


export function assessTurn(
  model: PageModel,
  anchor: Anchor,
  previous: Previous,
  options: SettleOptions
): Verdict {
  const reads = previous.reads + 1
  const waiting = (reason: string): Verdict => ({
    state: 'waiting',
    reason,
    text: '',
    hash: '',
    reads,
    stableReads: 0
  })
  const failed = (reason: string): Verdict => ({
    state: 'error',
    reason,
    text: '',
    hash: '',
    reads,
    stableReads: 0
  })

  if (anchor.conversationKey && model.conversationKey && anchor.conversationKey !== model.conversationKey) {
    return failed('conversation_changed')
  }

  const located = locateOwnTurn(model, anchor)
  // Strict ownership: our question must be rendered exactly once and be the
  // newest user turn. Anything else fails closed instead of borrowing an answer.
  if (located.kind === 'ambiguous') return failed('own_turn_ambiguous')
  if (located.kind === 'superseded') return failed('turn_advanced_without_answer')
  if (located.kind === 'absent') return waiting('own_turn_not_rendered')

  // The page itself says our message never arrived. The reader scopes that notice
  // to the newest user node, and we are only here when our own turn IS the newest
  // one, so the notice can only be about our message.
  if (model.deliveryError !== null && model.deliveryError.trim() !== '') {
    return failed('delivery_not_confirmed')
  }

  const submitted = normalize(options.submittedText)
  const fresh = ownTurnAnswers(model, anchor)
  let firstAnswer = 0
  while (
    firstAnswer < fresh.length &&
    submitted !== '' &&
    normalize(fresh[firstAnswer].text) === submitted
  ) {
    firstAnswer += 1
  }
  const ours = fresh.slice(firstAnswer).filter((answer) => answer.text.trim() !== '')

  if (ours.length === 0) {
    return waiting('waiting_for_turn_answer')
  }

  const text = ours
    .map((answer) => answer.text.trim())
    .join('\n\n')
    .trim()
  const hash = fingerprint(text)
  const stableReads = previous.hash === hash ? previous.stableReads + 1 : 1
  const done = (reason: string): Verdict => ({
    state: 'complete',
    reason,
    text,
    hash,
    reads,
    stableReads
  })
  const stillWaiting = (reason: string): Verdict => ({
    state: 'waiting',
    reason,
    text,
    hash,
    reads,
    stableReads
  })

  if (text === submitted) return stillWaiting('answer_echoes_question')
  if (model.streaming === true) return stillWaiting('page_reports_streaming')
  if (model.complete === false) return stillWaiting('page_reports_incomplete')
  if (model.pendingTurn === true) return stillWaiting('page_reports_pending_turn')
  if (model.complete === true) return done('page_signal_same_turn')
  if (stableReads > options.settleReads) return done('quiescence_same_turn')
  return stillWaiting('waiting_for_stability')
}
