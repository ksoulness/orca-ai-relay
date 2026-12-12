// The panel <-> worker contract, declared once. The HTML panel reads the same
// names through `window.orca.plugin.request(name, input)`; src/worker.ts
// registers them with `orca.panels.handle(name, handler)`.
import type { MemberState } from './core/model'
import type { MemberId } from './core/targets'

declare module 'orca' {
  interface PluginRequests {
    /** Everything the panel draws: roster, members, linkage, bridge state, turns. */
    'group.state': { output: GroupStateView }
    /** Records one operator message and starts one asynchronous job per target. */
    'group.send': { input: { clientTurnId: string; text: string }; output: SendOutcome }
    /** Re-probes the selected members' tabs over the bridge. */
    'group.probe': { output: BridgeProbeView }
    /**
     * Read-only replay of one question against one member: what ownership would
     * decide now, with no submit and no page write. The repair tool for a result
     * that was proven invalid.
     */
    'group.replay': {
      input: { member: MemberIdView; body: string }
      output: ReplayView
    }
    /** Removes exactly the named turns: a scoped repair, never a blanket reset. */
    'group.drop': { input: { ids: string[] }; output: { removed: number; state: GroupStateView } }
    /**
     * Forgets this panel's own recorded group turns. Never touches a page, never
     * touches the roster or the settings, and refuses while a turn is still running.
     */
    'group.clear': { output: ClearOutcome }
    /** Reads one member's tab again and advances its turn if it is still waiting. */
    'group.refresh': { input: { member: MemberIdView }; output: { state: GroupStateView } }
    /**
     * Read-only recovery of the newest turn's delivery-unproven rows: a submit
     * whose acceptance could not be proven inside the write segment is a possible
     * delivery, so the page is asked once more and strict same-turn ownership
     * decides. No click, no Enter, no resend.
     */
    'group.reconcile': { output: ReconcileView }
    /**
     * One targeted re-send of ONE row that provably never reached its page (the
     * dispatch was refused before typing). The claim happens inside the serialized
     * turn write, so it can happen at most once per row; the original prompt text is
     * used unchanged, in the same bound tab.
     */
    'group.retry': { input: { member: MemberIdView }; output: RetryOutcome }
    /**
     * Copies ONE bubble the operator points at on that member's page into the row as a
     * separate, explicitly sourced supplement. The bubble's text is read from the page
     * by the plugin; the row's own attribution is not changed and nothing is sent.
     */
    'group.supplement': {
      input: { member: MemberIdView; answerIndex: number }
      output: SupplementOutcome
    }
    /** Saves the selected roster; only known members are accepted. */
    'group.roster': {
      input: { members: MemberIdView[] }
      output: { state: GroupStateView; rejected: string[] }
    }
    /** Reports what the process transport can do on this host. */
    'group.diag': { output: TransportDiagView }
    /** Saves the plugin's own settings from the panel; only declared keys are accepted. */
    'group.configure': {
      input: { patch: Record<string, string | number | boolean> }
      output: { state: GroupStateView; saved: string[]; rejected: string[] }
    }
  }
  interface PluginPanelEvents {
    /** A turn, a probe or the roster changed; the panel re-renders from the payload. */
    'group.changed': { state: GroupStateView }
  }
}

export type MemberIdView = MemberId
export type MemberStateView = MemberState

export type MemberRowView = {
  member: MemberIdView
  label: string
  state: MemberStateView
  /** Which rule decided the state: the page signal, quiescence, or the refusal reason. */
  reason: string | null
  replyText: string | null
  errorCode: string | null
  errorMessage: string | null
  anchorTurn: number | null
  reads: number
  stableReads: number
  updatedAt: number | null
  /**
   * A bubble the operator pointed at on the member's page, copied verbatim. Shown as
   * a separate, explicitly sourced block - never as this row's answer.
   */
  supplement: { text: string; source: string; at: number } | null
}

export type GroupTurnView = {
  id: string
  createdAt: number
  targets: MemberIdView[]
  body: string
  raw: string
  members: MemberRowView[]
}

export type MemberStatusView = {
  member: MemberIdView
  label: string
  token: string
  /** The exact tab binding this member is guarded by. */
  urlPrefix: string
  hosts: string[]
  selected: boolean
  /** Why this member's route is gated, or null when it is usable. */
  gated: string | null
  bound: boolean
  pageId: string | null
  url: string | null
  conversationKey: string | null
  /** The in-page identity the binding proved, when the URL carries no conversation id. */
  conversationAnchor: string | null
  /** `selector` (exact row selector) or `text` (first user turn fingerprint). */
  conversationAnchorKind: string | null
  /** One short sentence for the panel; never page content. */
  detail: string
  /** An unsent draft sits in that tab's composer, so nothing will be typed over it. */
  draft: boolean
  checkedAt: number | null
  /**
   * The readiness of this member right now: the live bridge configuration and the
   * last verified binding, never the terminal outcome of an older task.
   */
  readiness: ReadinessView
}

export type ReadinessView = {
  /** `ready` and `paused` are the two readiness answers; the rest say why not. */
  state: 'ready' | 'paused' | 'unavailable' | 'unbound' | 'unverified'
  /** The code that decided it: a gate, or a binding/transport fact. */
  reason: string | null
}

export type BridgeProbeView = {
  ok: boolean
  code: string | null
  message: string
  checkedAt: number
  members: MemberStatusView[]
}

export type LinkageView = {
  /** The workspace the members' tabs live in, if the workspace list confirms it. */
  workspaceId: string | null
  workspaceName: string | null
  workspacePath: string | null
  /** The relay bot the operator names; the plugin SDK cannot query bots. */
  botId: string
  botVerified: boolean
  note: string
}

export type GroupStateView = {
  turns: GroupTurnView[]
  members: MemberStatusView[]
  roster: MemberIdView[]
  /** Whether the member status section is folded; a real plugin setting. */
  statusCollapsed: boolean
  linkage: LinkageView
  bridge: {
    enabled: boolean
    scriptConfigured: boolean
    scriptPath: string
    pwsh: string
    orcaCli: string
    liveWrites: boolean
    transport: { running: boolean; pid: string | null } | null
    lastProbe: { code: string | null; message: string; checkedAt: number } | null
  }
  limits: { dedupeWindowMs: number; settleReads: number; memberDeadlineMs: number }
}

export type ReplayView = {
  member: MemberIdView
  state: 'complete' | 'waiting' | 'error'
  reason: string
  /** The rendered user turn our question was found at, or null when absent. */
  userTurn: number | null
  /** How many user turns the page renders, and how many answers it reports. */
  renderedUserTurns: number
  answers: number
  text: string
  errorCode: string | null
  errorMessage: string | null
}

export type TransportDiagView = {
  /** Whether the plugin could start its one fixed child process. */
  spawn: boolean
  running: boolean
  pid: string | null
  /** The fixed command line, shown so the operator can audit it. */
  command: string
  detail: string
}

export type ReconcileView = {
  /** The turn examined (always the newest one), or null when nothing is stored. */
  turnId: string | null
  /** How many uncertain rows were re-read, read-only. */
  checked: number
  /** Rows this pass resolved on their own card. */
  resolved: { member: MemberIdView; state: string; reason: string }[]
  /** Rows the page still does not prove, and why. Nothing was changed for them. */
  unresolved: { member: MemberIdView; reason: string }[]
  /** Completed rows whose text was re-derived from the page with the current reader. */
  refreshed: { member: MemberIdView; from: number; to: number }[]
  /**
   * Whether a NEW dispatch to that member would be refused by the scoped preflight
   * right now, and why. Read-only: nothing is sent.
   */
  preflight: { member: MemberIdView; blocked: boolean; reason: string }[]
  state: GroupStateView
}

export type SendOutcome =
  | { ok: true; turn: GroupTurnView; duplicateOf: null }
  | { ok: true; turn: GroupTurnView; duplicateOf: string }
  | { ok: false; code: string; message: string; turn: null }

export type ClearOutcome =
  | { ok: true; removed: number; state: GroupStateView }
  | { ok: false; code: 'turn_in_flight'; message: string; state: GroupStateView }

export type RetryOutcome =
  | { ok: true; turnId: string; member: MemberIdView; claimed: true; message: string }
  | { ok: false; code: string; message: string }

export type SupplementOutcome =
  | { ok: true; already: boolean; text: string; state: GroupStateView }
  | { ok: false; code: string; message: string }
