// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import type { SessionView } from '../api/agents'
import type { FeedbackVote } from '../api/agentGateway'
import { DAY } from './agentInsights'

export interface Sample {
  id: string
  version: string
  at: number
  outcome: 'failed' | 'expired' | 'unrated' | 'positive' | 'negative' | 'mixed'
  corrected: boolean
}
export function samples(
  sessions: SessionView[],
  votes: FeedbackVote[],
  agent: string,
  days: number,
  now: number,
  roots: boolean,
) {
  const byRun = new Map<string, FeedbackVote[]>()
  for (const vote of votes) {
    if (vote.agent !== agent) continue
    const group = byRun.get(vote.session_id) ?? []
    group.push(vote)
    byRun.set(vote.session_id, group)
  }
  const rows: Sample[] = []
  let invalid = 0,
    excluded = 0
  for (const s of sessions) {
    if (s.agent !== agent || (roots && s.parent_session_id)) continue
    const at = Date.parse(s.created_at)
    if (!Number.isFinite(at) || at > now) {
      invalid++
      continue
    }
    if (at < now - days * DAY) continue
    if (!s.agent_version || !['completed', 'failed', 'expired'].includes(s.status)) {
      excluded++
      continue
    }
    const matching = byRun.get(s.id)?.filter((v) => v.agent_version === s.agent_version) ?? []
    const up = matching.some((v) => v.rating === 'up')
    const down = matching.some((v) => v.rating === 'down')
    const outcome =
      s.status === 'failed' || s.status === 'expired'
        ? s.status
        : down
          ? up
            ? 'mixed'
            : 'negative'
          : up
            ? 'positive'
            : 'unrated'
    rows.push({
      id: s.id,
      at,
      version: s.agent_version,
      outcome,
      corrected: matching.some((v) => v.correction?.trim()),
    })
  }
  rows.sort((a, b) => b.at - a.at)
  return { rows, invalid, excluded }
}

// Wilson score interval for the fraction of rated completions with any downvote.
export function interval(hits: number, n: number) {
  if (!n) return null
  const z = 1.959964,
    p = hits / n
  const center = p + (z * z) / (2 * n)
  const width = z * Math.sqrt((p * (1 - p) + (z * z) / (4 * n)) / n)
  const divisor = 1 + (z * z) / n
  return {
    low: hits === 0 ? 0 : (center - width) / divisor,
    high: hits === n ? 1 : (center + width) / divisor,
  }
}

export function cohort(rows: Sample[], version: string) {
  const counts = { positive: 0, negative: 0, mixed: 0, unrated: 0, failed: 0, expired: 0 }
  for (const r of rows) if (r.version === version) counts[r.outcome]++
  const issues = counts.negative + counts.mixed
  const rated = issues + counts.positive
  const completed = rated + counts.unrated
  const runs = completed + counts.failed + counts.expired
  return {
    ...counts,
    issues,
    rated,
    completed,
    runs,
    coverage: completed ? rated / completed : null,
    completion: runs ? completed / runs : null,
    issueRate: rated ? issues / rated : null,
    interval: interval(issues, rated),
    // Sensitivity bounds if every unrated completion were positive or negative.
    best: completed ? issues / completed : null,
    worst: completed ? (issues + counts.unrated) / completed : null,
  }
}
type Cohort = ReturnType<typeof cohort>
export const initialPolicy = { minimum: '20', coverage: '25', increase: '5', drop: '5' }
export type Policy = typeof initialPolicy
export function assess(base: Cohort, next: Cohort, policy: Policy) {
  const { minimum, coverage, increase, drop } = policy
  if (
    !/^[1-9]\d{0,5}$/.test(minimum) ||
    ![coverage, increase, drop].every((v) => /^\d{1,3}$/.test(v) && Number(v) <= 100)
  )
    return null
  const gaps: string[] = [],
    warnings: string[] = []
  for (const [label, c] of [
    ['Baseline', base],
    ['Candidate', next],
  ] as const) {
    if (c.rated < Number(minimum))
      gaps.push(label + ' needs ' + (Number(minimum) - c.rated) + ' more rated completions')
    if (c.coverage === null || 100 * c.rated < Number(coverage) * c.completed)
      gaps.push(label + ' lacks feedback coverage')
  }
  const delta = (a: number | null, b: number | null) => (a === null || b === null ? null : (b - a) * 100)
  const issueChange = delta(base.issueRate, next.issueRate)
  const completionChange = delta(base.completion, next.completion)
  if (issueChange !== null && issueChange > Number(increase) + 1e-10)
    warnings.push('Downvote rate increased beyond tolerance')
  if (completionChange !== null && completionChange < -Number(drop) - 1e-10)
    warnings.push('Completion rate dropped beyond tolerance')
  return {
    issueChange,
    completionChange,
    gaps,
    warnings,
    state: gaps.length
      ? 'Insufficient evidence'
      : warnings.length
        ? 'Review regression'
        : 'Within tolerances',
  }
}

export function reviewQueue(rows: Sample[], version: string, filter: string) {
  return rows.filter(
    (r) =>
      r.version === version &&
      (filter === 'issues'
        ? ['mixed', 'negative'].includes(r.outcome)
        : filter === 'failures'
          ? ['failed', 'expired'].includes(r.outcome)
          : filter === 'corrected'
            ? r.corrected
            : r.outcome === filter),
  )
}
