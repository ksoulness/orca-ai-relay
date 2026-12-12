// Persisted group turns: creation, dedupe, per-member patches, pruning and the
// panel's own view of them. Pure functions over plain data, so the worker keeps
// no state a restart would lose and every rule here is testable in Node.
import type { GroupTurnView, MemberRowView } from '../protocol'
import { fingerprint } from './hash'
import { emptyResult, type Anchor, type GroupTurn, type MemberResult, type MemberState } from './model'
import { MEMBER_LABELS, MEMBERS, type MemberId, messageKey } from './targets'

/** How many group turns stay in the store. */
export const TURN_LIMIT = 40
/** The same message to the same members inside this window is one message, not two. */
export const DEDUPE_WINDOW_MS = 90_000
/** The plugin's storage key for the persisted turns. */
export const TURN_KEY = 'group.turns.v1'

export function createTurn(args: {
  seq: number
  now: number
  raw: string
  body: string
  targets: readonly MemberId[]
}): GroupTurn {
  const targets = MEMBERS.filter((member) => args.targets.includes(member))
  const key = messageKey(targets, args.body)
  return {
    id: `gt-${args.seq}-${fingerprint(`${args.now}:${key}`)}`,
    createdAt: args.now,
    raw: args.raw,
    body: args.body,
    targets,
    key,
    members: targets.map((member) => emptyResult(member))
  }
}

/** The still-live earlier turn this message duplicates, if any. Never a retry. */
export function findDuplicate(
  turns: readonly GroupTurn[],
  key: string,
  now: number,
  windowMs: number = DEDUPE_WINDOW_MS
): GroupTurn | null {
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const turn = turns[i]
    if (turn.key !== key) continue
    if (now - turn.createdAt > windowMs) return null
    return turn
  }
  return null
}

export function patchMember(
  turns: readonly GroupTurn[],
  turnId: string,
  member: MemberId,
  patch: Partial<MemberResult> & { state?: MemberState }
): GroupTurn[] {
  return turns.map((turn) => {
    if (turn.id !== turnId) return turn
    return {
      ...turn,
      members: turn.members.map((row) => (row.member === member ? { ...row, ...patch } : row))
    }
  })
}

export function getTurn(turns: readonly GroupTurn[], turnId: string): GroupTurn | null {
  return turns.find((turn) => turn.id === turnId) ?? null
}

/**
 * Removes exactly the named turns and nothing else: a scoped data repair for a
 * result that was proven invalid, never a blanket reset of the operator's history.
 */
export function dropTurns(turns: readonly GroupTurn[], ids: readonly string[]): GroupTurn[] {
  const doomed = new Set(ids)
  return turns.filter((turn) => !doomed.has(turn.id))
}

/** Reads the persisted turns back; anything that is not a turn row is dropped, not trusted. */
export async function loadTurns(storage: {
  get(key: string): Promise<unknown>
}): Promise<GroupTurn[]> {
  const value = await storage.get(TURN_KEY)
  if (!Array.isArray(value)) return []
  return value.filter(
    (row): row is GroupTurn =>
      typeof row === 'object' && row !== null && typeof (row as GroupTurn).id === 'string'
  )
}

export function pruneTurns(turns: readonly GroupTurn[], limit: number = TURN_LIMIT): GroupTurn[] {
  if (turns.length <= limit) return [...turns]
  return turns.slice(turns.length - limit)
}

export function isLive(result: MemberResult): boolean {
  return result.state === 'queued' || result.state === 'submitting' || result.state === 'waiting'
}

export function toMemberRow(result: MemberResult): MemberRowView {
  return {
    member: result.member,
    label: MEMBER_LABELS[result.member],
    state: result.state,
    reason: result.reason,
    replyText: result.replyText,
    errorCode: result.errorCode,
    anchorTurn: null,
    errorMessage: result.errorMessage,
    // The strict anchor has no turn number: what identifies our turn is the exact\n    // question, so the panel shows nothing here rather than a stale index.\n    anchorTurn: null,
    reads: result.reads,
    stableReads: result.stableReads,
    updatedAt: result.updatedAt,
    supplement: result.supplement
      ? { text: result.supplement.text, source: result.supplement.source, at: result.supplement.at }
      : null
  }
}

/** Newest first: the panel reads top-down and the operator looks at the latest group turn. */
export function toTurnView(turn: GroupTurn): GroupTurnView {
  return {
    id: turn.id,
    createdAt: turn.createdAt,
    targets: [...turn.targets],
    body: turn.body,
    raw: turn.raw,
    members: turn.members.map(toMemberRow)
  }
}

export function toTurnViews(turns: readonly GroupTurn[]): GroupTurnView[] {
  return [...turns].reverse().map(toTurnView)
}
