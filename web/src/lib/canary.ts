// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import type { CanaryStats, CanaryView } from '../api/agentGateway'

/** The shares an admin can pick; the runtime accepts any whole number from 1 to 50. */
export const CANARY_SHARES = [5, 10, 25, 50] as const

/** Thumbs-down share of the rated runs, in whole percent; null when nothing is rated. */
export function downPercent(s: CanaryStats): number | null {
  return s.rated === 0 ? null : Math.floor((s.down * 100) / s.rated)
}

/** One side of the comparison: "12 runs, 1 failed, 25% thumbs-down (4 rated)". */
export function describeStats(s: CanaryStats): string {
  const down = downPercent(s)
  const rated = down === null ? 'none rated yet' : `${down}% thumbs-down of ${s.rated} rated`
  return `${s.runs} run${s.runs === 1 ? '' : 's'}, ${s.failed} failed, ${rated}`
}

/** What the rule that stops the canary is waiting for, in plain words. */
export function abortRuleText(v: CanaryView): string {
  const r = v.abort_rule
  return `It stops by itself if ${r.failed_runs} of its runs fail, or if its thumbs-down rate is ${r.thumbs_down_gap_points} points above the live version's over at least ${r.min_rated_runs} rated runs.`
}

/** The last canary, when it ended on its own and the person should know why (aborted); null otherwise. */
export function abortedNotice(v: CanaryView | null): string | null {
  if (!v || v.state !== 'aborted') return null
  return `The last canary of ${v.version.slice(0, 8)} was stopped: ${v.reason ?? 'it failed the stop rule'}. The live version serves every new session.`
}
