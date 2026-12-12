// What the panel may say about one member RIGHT NOW.
//
// The member-status list must never label current readiness with a terminal
// outcome of an older task. An old `blocked/live_writes_disabled` row is that
// task's own history and stays in its card; it says nothing about this moment.
// Readiness is therefore only about the live write gate, the exact bridge
// configuration and the binding the last probe actually verified. Whether a job
// is running is a fact about ONE card, and the card shows it: it is deliberately
// not part of readiness, so a finished turn can never leave the list saying
// "busy" from a cached row.
import type { ReadinessView } from '../protocol'

export type ReadinessFacts = {
  /** A route the plugin refuses outright; reported as-is instead of a guess. */
  gated: string | null
  bridgeEnabled: boolean
  scriptConfigured: boolean
  liveWrites: boolean
  /** The last probe's own failure code, when the bridge could not answer at all. */
  probeError: string | null
  /** A binding the last probe verified; never an inference from a turn row. */
  bound: boolean
  checkedAt: number | null
}

export function memberReadiness(facts: ReadinessFacts): ReadinessView {
  if (facts.gated) return { state: 'unavailable', reason: facts.gated }
  if (!facts.bridgeEnabled) return { state: 'paused', reason: 'bridge_disabled' }
  if (!facts.scriptConfigured) return { state: 'unavailable', reason: 'bridge_not_configured' }
  if (!facts.liveWrites) return { state: 'paused', reason: 'live_writes_disabled' }
  if (facts.probeError) return { state: 'unavailable', reason: facts.probeError }
  if (facts.checkedAt === null) return { state: 'unverified', reason: 'not_probed' }
  if (!facts.bound) return { state: 'unbound', reason: 'tab_not_bound' }
  return { state: 'ready', reason: null }
}
