// The persisted shape of one group turn and of each member's own result.
//
// Nothing here is optimistic: a member starts as `queued` and only ever reaches
// `complete` through a verdict from ./completion, which requires an answer that
// provably belongs to our own turn plus a page signal or repeated identical reads.
import type { MemberId } from './targets'

export type MemberState =
  | 'queued'
  | 'submitting'
  | 'waiting'
  | 'complete'
  | 'blocked'
  | 'error'
  | 'skipped'

/** One assistant bubble the page shows, with the turn it belongs to when known. */
export type PageAnswer = { index: number; turn: number | null; text: string }

/** What one read of a member's tab reports. Never credentials, never cookies. */
export type PageModel = {
  pageId: string | null
  url: string | null
  conversationKey: string | null
  /** The user turns the page itself renders, in order (empty when it names none). */
  turns: string[]
  answers: PageAnswer[]
  streaming: boolean | null
  complete: boolean | null
  pendingTurn: boolean | null
  composerText: string | null
  /**
   * A transport failure the page itself reports on the newest user turn (for
   * example "未确认送达"). Reported only for OUR own submitted node, never for an
   * older alert, and never inferred.
   */
  deliveryError: string | null
}

/** Where our own turn sits in the conversation, captured at submit time. */
export type Anchor = {
  /**
   * Identity of the exact question we submitted, whitespace-folded after the
   * reader removed the site's speaker wrapper. It is evidence for logs and the
   * replay output; ownership itself is decided by `questionText`.
   */
  questionFingerprint: string
  /** The question text as submitted, folded - compared by equality, nothing else. */
  questionText: string
  conversationKey: string | null
}

export type MemberResult = {
  member: MemberId
  state: MemberState
  /** Which rule decided the current state, in one short token. */
  reason: string | null
  replyText: string | null
  errorCode: string | null
  errorMessage: string | null
  anchor: Anchor | null
  pageId: string | null
  reads: number
  stableReads: number
  updatedAt: number | null
  /**
   * Set only on a row this plugin re-sent once, by hand: the clean baseline measured
   * at claim time (page idle, our prompt absent). It lets that single row be judged
   * on FRESH evidence, and it is never used to relax any other row.
   */
  retry?: RetryBaseline | null
  /**
   * A bubble the OPERATOR pointed at on the member's own page, copied verbatim by the
   * plugin. It is displayed beside the row with its own explicit label and never
   * becomes the row's answer: the row's attribution stays exactly what it was.
   */
  supplement?: MemberSupplement | null
}

export type MemberSupplement = {
  /** The page's own text, copied by the plugin from the member's tab - never typed. */
  text: string
  /** Shown to the operator, so this can never be mistaken for our own answer. */
  source: string
  at: number
  /** Which bubble on that page it is, so the same one is never added twice. */
  answerIndex: number
  /** Our own user turn on that page, for the record. */
  turnIndex: number
  pageId: string | null
}

export type RetryBaseline = {
  at: number
  /** How many user turns and answers the page rendered when the re-send was claimed. */
  turns: number
  answers: number
}

export type GroupTurn = {
  id: string
  createdAt: number
  /** The operator's own message, kept so the panel can show exactly what was sent. */
  raw: string
  body: string
  targets: MemberId[]
  /** Message identity for dedupe; the same body to the same targets is the same message. */
  key: string
  members: MemberResult[]
}

export function emptyResult(member: MemberId): MemberResult {
  return {
    member,
    state: 'queued',
    reason: null,
    replyText: null,
    errorCode: null,
    errorMessage: null,
    anchor: null,
    pageId: null,
    reads: 0,
    stableReads: 0,
    updatedAt: null,
    retry: null,
    supplement: null
  }
}
