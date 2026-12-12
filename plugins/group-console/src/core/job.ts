// One member's own asynchronous job inside one group turn.
//
// Each member is driven independently and serially: bind the exact tab, refuse a
// tab that holds an unsent draft, submit once, then read until a verdict says the
// answer is provably finished. There is no retry and no resend: an uncertain
// outcome is reported as it is. While one member's job is running, no second job
// touches the same tab (the worker queues them), so two writes never overlap.
import type { Anchor, MemberResult, MemberState } from './model'
import { assessTurn, locateOwnTurn, normalize, questionFingerprint } from './completion'
import { dispatchGate } from './reconcile'
import type { BridgeResult, MemberRead, MemberTarget } from './bridge'

export type JobPatch = Partial<MemberResult> & { state: MemberState }

export type BridgePort = {
  read(member: MemberTarget, pageId: string | null): Promise<BridgeResult<MemberRead>>
  submit(member: MemberTarget, pageId: string, text: string): Promise<BridgeResult<Anchor>>
}

export type JobDeps = {
  target: MemberTarget
  /** Exactly what will be typed; also what an echo of our own message is compared against. */
  body: string
  /**
   * Transport for this member: one read, at most one submit, no retry.
   */
  bridge: BridgePort
  patch(patch: JobPatch): Promise<void>
  now(): number
  sleep(ms: number): Promise<void>
  settleReads: number
  pollMs: number
  deadlineMs: number
}

export type JobOutcome = 'complete' | 'blocked' | 'error'

const ERROR_TEXT: Record<string, string> = {
  tab_not_bound: '没有绑定到这个成员：本地绑定里的 pageId 找不到对应的标签页。',
  tab_moved: '标签页已离开该成员的绑定，未输入任何内容。',
  binding_missing: '该成员没有本地绑定（bridge/members.local.json），拒绝按前缀猜标签页。',
  binding_not_pinned: '本地绑定里没有这个成员的 pageId，拒绝按前缀猜标签页。',
  binding_page_missing: '绑定的 pageId 在工作区里找不到（可能已关闭或换了工作区），不会改用同前缀的别的标签页。',
  binding_prefix_mismatch: '绑定的标签页当前 URL 或主机与该成员不符，未做任何读写。',
  workspace_mismatch: '绑定的标签页不在配置的工作区里，未做任何读写。',
  workspace_inconsistent: '请求的工作区与本地绑定不一致，未做任何读写。',
  pin_inconsistent: '调用方给的 pageId 与本地绑定不一致，未做任何读写。',
  draft_present: '该标签页的输入框里已有未发送的草稿，为避免覆盖草稿，未输入任何内容。',
  conversation_changed: '绑定的标签页已经切到别的会话（会话标识或内容锚点不符），未做任何读写。',
  turn_advanced_without_answer: '我们的回合之后已经出现更晚的回合，却没有属于我们的回答，停止收集。',
  answer_echoes_question: '页面上唯一的“回答”就是发送出去的原消息，不算回答，继续等待。',
  page_model_unavailable: '页面读取没有返回模型，无法判断是否完成。',
  live_writes_disabled: '实写未开启（设置项 bridge.liveWrites），未向页面输入任何内容。',
  deadline_exceeded: '等待超过单成员上限，仍未证实完成；不把未证实的文本当作答案。',
  delivery_unconfirmed: '点击只发生一次，但始终没有在我们自己的用户回合上证实这次投递；不重发、不补点，按未证实处理。',
  delivered_no_answer: '投递已证实（页面上有且仅有我们那条用户回合），但页面没有给出属于它的回答。',
  answer_still_generating: '投递已证实，回答仍在生成，尚未证实完成。',
  reconciled_same_turn: '只读核对：我们的用户回合唯一且最新，页面为它配了一条回答。',
  attribution_ambiguous: '投递已证实，但无法证明哪条回答属于这一问：我们上一问在页面上紧挨着它且从未得到回答，页面只给顺序、没有「哪条回答答哪一问」的标识；不把它算作本回合答案。',
  page_busy:
    '这个成员的页面正在生成上一条内容（页面自己的生成信号），所以这次没有派发，避免两条提问叠在一起。' +
    '等它生成完再从本面板派发即可；本面板不会自动重发，也不会替你切换会话。',
  prior_turn_unanswered:
    '历史记录：这一次是在输入任何内容之前就被挡下的（页面当时在生成上一条内容），所以这条提问从未发送出去。' +
    '需要的话可以对这一行用「补发」，它只会补发这一行、且最多一次。',
  bridge_disabled: '桥未启用（bridge.enabled）。',
  bridge_not_configured: '未配置桥脚本路径（bridge.script）。',
  workspace_not_configured: '未配置承载标签页的工作区（设置项 relay.workspaceId）：桥只按工作区精确绑定，不退回“全部标签页”。',
  bridge_no_reply: '桥进程没有在超时内应答。'
}

export function describeErrorCode(code: string): string {
  return ERROR_TEXT[code] ?? `桥返回了未知错误 ${code}。`
}

export async function runMemberJob(deps: JobDeps): Promise<JobOutcome> {
  const { target, bridge, patch, now, sleep } = deps
  const started = now()

  await patch({ state: 'submitting', reason: 'binding_tab', updatedAt: now() })

  const first = await bridge.read(target, null)
  if (!first.ok) {
    await fail(codeOf(first.code), first.message)
    return 'error'
  }
  if (!first.value.bound || !first.value.pageId) {
    await fail('tab_not_bound', first.value.detail || describeErrorCode('tab_not_bound'))
    return 'error'
  }
  // A draft stops the job even when only the model carries it: typing over
  // something the operator did not send is never acceptable.
  const draftText = first.value.draft || (first.value.model?.composerText ?? '').trim() !== ''
  if (draftText) {
    await fail('draft_present', describeErrorCode('draft_present'))
    return 'error'
  }

  // A scoped preflight for this one member, read-only: if our previous question is
  // still sitting on the page without an answer, another one would overlap it and
  // make the pair of answers unattributable. Nothing is typed in that case.
  // A scoped, read-only preflight for this one member: only a page that says it is
  // working RIGHT NOW may stop the dispatch. A historical attribution this plugin
  // could not prove does not lock the tab - that stays a fact on its own card.
  const gate = dispatchGate(first.value.model)
  if (gate.blocked) {
    await fail('page_busy', describeErrorCode('page_busy'), first.value.pageId)
    return 'error'
  }

  const pageId = first.value.pageId
  const anchorBefore = first.value.model
  const answerCountBefore = anchorBefore ? anchorBefore.answers.length : 0

  const submitted = await bridge.submit(target, pageId, deps.body)
  // A click whose acceptance could not be proven inside the write segment is a
  // POSSIBLE delivery, not a failure: the composer emptied and a slow page renders
  // our turn seconds later. It enters the same strict read-only wait with the
  // anchor recorded now - no second click, no Enter fallback, no resend - and the
  // ordinary same-turn rule decides until the member deadline.
  const unprovenDelivery = !submitted.ok && submitted.code === 'send_unverified_no_turn'
  if (!submitted.ok && !unprovenDelivery) {
    if (submitted.code === 'live_writes_disabled') {
      await patch({
        state: 'blocked',
        reason: 'live_writes_disabled',
        errorCode: 'live_writes_disabled',
        errorMessage: submitted.message,
        pageId,
        updatedAt: now()
      })
      return 'blocked'
    }
    await fail(submitted.code, submitted.message, pageId)
    return 'error'
  }

  // Ownership is anchored on the question itself: the exact text we sent. Nothing
  // else is recorded, because nothing else may decide who an answer belongs to.
  const anchor: Anchor = {
    questionFingerprint: questionFingerprint(deps.body),
    questionText: normalize(deps.body),
    conversationKey:
      (submitted.ok ? submitted.value.conversationKey : null) ?? first.value.conversationKey
  }
  let previous = { hash: null as string | null, reads: 0, stableReads: 0 }
  // The page's own last word about whether it is still working on our turn.
  let pageSaidGenerating = false
  await patch({
    state: 'waiting',
    reason: unprovenDelivery ? 'awaiting_delivery_proof' : 'submitted',
    anchor,
    pageId,
    errorCode: null,
    errorMessage: null,
    updatedAt: now()
  })

  while (now() - started < deps.deadlineMs) {
    await sleep(deps.pollMs)
    const read = await bridge.read(target, pageId)
    if (!read.ok) {
      await fail(codeOf(read.code), read.message, pageId)
      return 'error'
    }
    if (!read.value.model) {
      await fail('page_model_unavailable', describeErrorCode('page_model_unavailable'), pageId)
      return 'error'
    }
    const verdict = assessTurn(read.value.model, anchor, previous, {
      settleReads: deps.settleReads,
      submittedText: deps.body
    })
    pageSaidGenerating =
      read.value.model.streaming === true ||
      read.value.model.pendingTurn === true ||
      read.value.model.complete === false
    previous = {
      hash: verdict.hash === '' ? null : verdict.hash,
      reads: verdict.reads,
      stableReads: verdict.stableReads
    }
    if (verdict.state === 'complete') {
      await patch({
        state: 'complete',
        reason: verdict.reason,
        replyText: verdict.text,
        reads: verdict.reads,
        stableReads: verdict.stableReads,
        errorCode: null,
        errorMessage: null,
        updatedAt: now()
      })
      return 'complete'
    }
    if (verdict.state === 'error') {
      await fail(verdict.reason, describeErrorCode(verdict.reason), pageId)
      return 'error'
    }
    await patch({
      state: 'waiting',
      reason: verdict.reason,
      reads: verdict.reads,
      stableReads: verdict.stableReads,
      updatedAt: now()
    })
  }

  // A page that was still generating when the cap expired is not the same fact as a
  // page that went quiet: the first is "delivered, still generating", and it stays
  // resolvable by a later read-only pass instead of looking like a failure.
  const expired = unprovenDelivery
    ? 'delivery_unconfirmed'
    : pageSaidGenerating
      ? 'answer_still_generating'
      : 'deadline_exceeded'
  await fail(expired, describeErrorCode(expired), pageId)
  return 'error'

  async function fail(code: string, message: string, boundPageId?: string): Promise<void> {
    await patch({
      state: 'error',
      reason: code,
      errorCode: code,
      errorMessage: message,
      replyText: null,
      pageId: boundPageId ?? (first.ok ? first.value.pageId : null),
      updatedAt: now()
    })
  }
}

function codeOf(code: string | undefined): string {
  return code && code !== '' ? code : 'bridge_failed'
}
