// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import type { ApprovalItem, SessionView } from '../api/agents'
import { TERMINAL } from './agentOverview'
import { elapsed } from './approvalReview'
import { summarizeChangeset } from './changeset'

const minute = 60000
const day = 24 * 60 * minute
export const priorities = {
  closed: 'Run ended',
  past: 'Past deadline',
  soon: 'Due soon',
  late: 'At or over target',
  waiting: 'Within target',
  unknown: 'Unknown age',
}
type Priority = keyof typeof priorities
export const priorityKeys = Object.keys(priorities) as Priority[]

function deadline(a: ApprovalItem, s?: SessionView) {
  const session = Date.parse(s?.expires_at ?? '')
  const seconds = a.kind === 'changeset' ? summarizeChangeset(a.planned_action)?.expiresAt : null
  const change = seconds ? new Date(seconds * 1000).getTime() : NaN
  if (Number.isFinite(change) && (!Number.isFinite(session) || change <= session))
    return { at: change, source: 'Changeset' }
  if (Number.isFinite(session)) return { at: session, source: 'Session' }
  return null
}

// Discard approval payloads and reviewer details before retaining data in the page.
export function snapshot(items: ApprovalItem[], sessions: SessionView[] | null, now: number) {
  const runs = new Map(sessions?.map((s) => [s.id, s]))
  const rows = items.map((a) => {
    const run = runs.get(a.session_id)
    const created = Date.parse(a.created_at)
    const decided = Date.parse(a.decided_at ?? '')
    return {
      id: a.id,
      session: a.session_id,
      agent: run?.agent ?? null,
      kind: a.kind,
      status: a.status,
      created,
      decided,
      latency: elapsed(a),
      failed: Boolean(a.apply_error),
      age: created <= now ? now - created : null,
      closed: !!run && TERMINAL.includes(run.status),
      deadline: deadline(a, run),
    }
  })
  return { rows, now, partial: sessions === null }
}
export type Snapshot = ReturnType<typeof snapshot>
type Row = Snapshot['rows'][number]
export interface Scope {
  days: number
  targetMinutes: number
  horizonMinutes: number
  agent: string | null
  kind: string
}

function priority(row: Row, scope: Scope, now: number): Priority {
  if (row.closed) return 'closed'
  if (row.deadline) {
    if (row.deadline.at <= now) return 'past'
    if (row.deadline.at <= now + scope.horizonMinutes * minute) return 'soon'
  }
  if (row.age === null) return 'unknown'
  return row.age >= scope.targetMinutes * minute ? 'late' : 'waiting'
}

function metrics() {
  return { arrivals: 0, approved: 0, denied: 0, expired: 0, failed: 0 }
}
function decision(stats: ReturnType<typeof metrics>, row: Row) {
  if (row.status === 'approved') stats.approved++
  if (row.status === 'denied') stats.denied++
  if (row.status === 'expired') stats.expired++
  if (row.failed) stats.failed++
}

function period(rows: Row[], start: number, end: number, target: number, includeEnd: boolean) {
  const totals = metrics()
  const times: number[] = []
  const inRange = (time: number) => time >= start && (time < end || (includeEnd && time === end))
  for (const row of rows) {
    if (inRange(row.created)) totals.arrivals++
    if (!inRange(row.decided) || row.status === 'pending') continue
    decision(totals, row)
    if (row.latency !== null && (row.status === 'approved' || row.status === 'denied'))
      times.push(row.latency)
  }
  times.sort((a, b) => a - b)
  return {
    ...totals,
    samples: times.length,
    p50: times[Math.ceil(times.length * 0.5) - 1] ?? null,
    p95: times[Math.ceil(times.length * 0.95) - 1] ?? null,
    within: times.filter((ms) => ms < target * minute).length,
  }
}

export function workload(data: Snapshot, scope: Scope) {
  const { now, partial } = data
  const { days, targetMinutes, horizonMinutes, agent, kind } = scope
  const rows = data.rows.filter((r) => (agent === '' || r.agent === agent) && (!kind || kind === r.kind))
  const start = now - days * day
  const pending = rows
    .filter((r) => r.status === 'pending')
    .map((row) => ({ ...row, priority: priority(row, scope, now) }))
  pending.sort(
    (a, b) =>
      priorityKeys.indexOf(a.priority) - priorityKeys.indexOf(b.priority) ||
      (a.deadline?.at ?? Infinity) - (b.deadline?.at ?? Infinity) ||
      (b.age ?? -1) - (a.age ?? -1) ||
      a.id.localeCompare(b.id),
  )
  const counts = { closed: 0, past: 0, soon: 0, late: 0, waiting: 0, unknown: 0 }
  const grouped = new Map<
    string,
    { kind: string; total: number; urgent: number; late: number; oldest: number | null }
  >()
  let late = 0
  for (const row of pending) {
    counts[row.priority]++
    const group = grouped.get(row.kind) ?? { kind: row.kind, total: 0, urgent: 0, late: 0, oldest: null }
    group.total++
    if (row.priority === 'soon' || row.priority === 'past') group.urgent++
    if (row.age !== null) {
      group.oldest = Math.max(group.oldest ?? 0, row.age)
      if (row.age >= targetMinutes * minute) {
        group.late++
        late++
      }
    }
    grouped.set(row.kind, group)
  }
  const groups = [...grouped.values()].sort(
    (a, b) =>
      b.urgent - a.urgent || b.late - a.late || b.total - a.total || a.kind.localeCompare(b.kind),
  )
  const width = days === 1 ? day / 24 : day
  const trend = Array.from({ length: days === 1 ? 24 : days }, (_, i) => ({
    from: start + width * i,
    ...metrics(),
  }))
  const bucket = (time: number) =>
    time >= start && time <= now
      ? trend[Math.min(trend.length - 1, Math.floor((time - start) / width))]
      : null
  const failures = []
  let undated = 0
  for (const row of rows) {
    const arrival = bucket(row.created)
    if (arrival) arrival.arrivals++
    if (row.status === 'pending') continue
    if (!Number.isFinite(row.decided) || row.decided > now) undated++
    const resolved = bucket(row.decided)
    if (resolved) {
      decision(resolved, row)
      if (row.failed) failures.push(row)
    }
  }
  failures.sort((a, b) => b.decided - a.decided)
  const summary = {
    asOf: new Date(now).toISOString(),
    partial,
    days,
    targetMinutes,
    horizonMinutes,
    counts,
    waiting: pending.length,
    late,
    undated,
    unmatched: rows.filter((r) => r.agent === null).length,
    current: period(rows, start, now, targetMinutes, true),
    previous: period(rows, start - days * day, start, targetMinutes, false),
    trend,
  }
  return { summary, pending, groups, failures }
}
export type Workload = ReturnType<typeof workload>
