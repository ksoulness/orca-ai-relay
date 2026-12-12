// What happens to a member that was still waiting when the plugin stopped.
//
// A worker restart (a code edit, a plugin reload, an Orca restart) kills every
// in-flight job. Before this file existed those rows stayed `waiting` forever,
// which looks like a live turn that will never move. So on startup every live row
// is resolved once, read-only:
//
//   * if the member's own tab can prove the answer with the anchor stored at
//     submit time, the row becomes `complete` with that text;
//   * otherwise it becomes an explicit `error` / `interrupted_by_reload`, which
//     says plainly that nothing more will happen and that nothing was resent.
//
// It never resubmits, never retries and never guesses: the same anchor rules the
// live job uses decide the outcome.
import { assessTurn } from './completion'
import type { Anchor, GroupTurn, MemberResult } from './model'
import { isLive } from './store'
import type { BridgeResult, MemberRead, MemberTarget } from './bridge'

export type RecoveryDeps = {
  targetFor: (member: MemberResult['member']) => MemberTarget
  read: (target: MemberTarget, pageId: string | null) => Promise<BridgeResult<MemberRead>>
  settleReads: number
  now: () => number
}

export type RecoveryReport = {
  checked: number
  completed: number
  interrupted: number
}

function interrupted(row: MemberResult, now: number, detail: string): MemberResult {
  return {
    ...row,
    state: 'error',
    reason: 'interrupted_by_reload',
    errorCode: 'interrupted_by_reload',
    errorMessage: `等待期间插件重启，本轮已停止跟踪（${detail}）。没有重发；需要结果请重新发一条。`,
    replyText: null,
    updatedAt: now
  }
}

/** Resolves every live member row of the given turns; returns new turns plus a count. */
export async function recoverInterrupted(
  turns: readonly GroupTurn[],
  deps: RecoveryDeps
): Promise<{ turns: GroupTurn[]; report: RecoveryReport }> {
  const report: RecoveryReport = { checked: 0, completed: 0, interrupted: 0 }
  const out: GroupTurn[] = []
  for (const turn of turns) {
    let touched = false
    const members: MemberResult[] = []
    for (const row of turn.members) {
      if (!isLive(row)) {
        members.push(row)
        continue
      }
      report.checked += 1
      const anchor = row.anchor as Anchor | null
      if (!anchor || !row.pageId) {
        members.push(interrupted(row, deps.now(), '没有可用的锚点'))
        report.interrupted += 1
        touched = true
        continue
      }
      const read = await deps.read(deps.targetFor(row.member), row.pageId)
      if (!read.ok || !read.value.model) {
        members.push(interrupted(row, deps.now(), read.ok ? '页面读取无模型' : read.code))
        report.interrupted += 1
        touched = true
        continue
      }
      const verdict = assessTurn(read.value.model, anchor, { hash: null, reads: row.reads, stableReads: 0 }, {
        settleReads: deps.settleReads,
        submittedText: turn.body
      })
      if (verdict.state === 'complete') {
        members.push({
          ...row,
          state: 'complete',
          reason: `${verdict.reason}_recovered`,
          replyText: verdict.text,
          reads: verdict.reads,
          stableReads: verdict.stableReads,
          errorCode: null,
          errorMessage: null,
          updatedAt: deps.now()
        })
        report.completed += 1
        touched = true
        continue
      }
      members.push(interrupted(row, deps.now(), `${verdict.reason}`))
      report.interrupted += 1
      touched = true
    }
    out.push(touched ? { ...turn, members } : turn)
  }
  return { turns: out, report }
}
