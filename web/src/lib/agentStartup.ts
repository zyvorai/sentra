// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import type { SessionView, StartPolicy } from '../api/agents'
import { DAY } from './agentInsights'

export interface Scope {
  agent: string
  version: string
  policy: StartPolicy | ''
  days: number
  target: number
}

export function parseTarget(raw: string) {
  const n = Number(raw)
  return /^\d+$/.test(raw) && Number.isSafeInteger(n) && n > 0 ? n : null
}

function measured(row: SessionView): row is SessionView & { startup_ms: number } {
  return (
    typeof row.startup_ms === 'number' && Number.isSafeInteger(row.startup_ms) && row.startup_ms >= 0
  )
}

function distribution(rows: SessionView[], target: number) {
  const times = rows
    .filter(measured)
    .map((r) => r.startup_ms)
    .sort((a, b) => a - b)
  const percentile = (p: number) => times[Math.ceil(times.length * p) - 1] ?? null
  return {
    sessions: rows.length,
    samples: times.length,
    p50: percentile(0.5),
    p95: percentile(0.95),
    over: times.filter((t) => t > target).length,
  }
}

function summarize(rows: SessionView[], target: number) {
  const warm = rows.filter((r) => r.start_mode === 'warm')
  const cold = rows.filter((r) => r.start_mode === 'cold')
  const hits = warm.filter((r) => r.start_policy === 'prefer-warm').length
  const fallback = cold.filter((r) => r.start_policy === 'prefer-warm').length
  return {
    all: distribution(rows, target),
    warm: distribution(warm, target),
    cold: distribution(cold, target),
    hits,
    fallback,
    hitRate: hits + fallback ? hits / (hits + fallback) : null,
    forced: cold.filter((r) => r.start_policy === 'cold-only').length,
    unknownMode: rows.length - warm.length - cold.length,
  }
}

export function startupReport(rows: SessionView[], scope: Scope, now: number) {
  const { agent, version, policy, days, target } = scope
  const span = days * DAY
  const current: SessionView[] = []
  const previous: SessionView[] = []
  const groups = new Map<string, { agent: string; version: string; rows: SessionView[] }>()
  const buckets = Array.from({ length: days === 1 ? 24 : days }, () => [] as SessionView[])
  const width = span / buckets.length
  let invalidDates = 0
  for (const row of rows) {
    if (
      (agent && agent !== row.agent) ||
      (version && version !== row.agent_version) ||
      (policy && policy !== row.start_policy)
    )
      continue
    const age = now - Date.parse(row.created_at)
    if (!Number.isFinite(age) || age < 0) {
      invalidDates++
      continue
    }
    if (age > span * 2) continue
    if (age > span) {
      previous.push(row)
      continue
    }
    current.push(row)
    buckets[Math.min(buckets.length - 1, Math.floor((span - age) / width))].push(row)
    const key = JSON.stringify([row.agent, row.agent_version])
    const group = groups.get(key) ?? { agent: row.agent, version: row.agent_version, rows: [] }
    group.rows.push(row)
    groups.set(key, group)
  }
  const releases = Array.from(groups.values(), (g) => {
    const timed = g.rows
      .filter(measured)
      .filter((r) => r.start_policy === 'prefer-warm')
      .sort((a, b) => a.startup_ms - b.startup_ms)
    const warm = timed.find((r) => r.start_mode === 'warm')
    const cold = timed.reverse().find((r) => r.start_mode === 'cold')
    return {
      agent: g.agent,
      version: g.version,
      stats: summarize(g.rows, target),
      pair: warm && cold ? new URLSearchParams({ a: warm.id, b: cold.id }).toString() : null,
    }
  }).sort(
    (a, b) =>
      b.stats.all.over - a.stats.all.over ||
      (b.stats.all.p95 ?? -1) - (a.stats.all.p95 ?? -1) ||
      a.agent.localeCompare(b.agent) ||
      a.version.localeCompare(b.version),
  )
  const trend = buckets.map((bucket, i) => ({
    from: now - span + i * width,
    ...distribution(bucket, target),
  }))
  const slow = current
    .filter(measured)
    .filter((r) => r.startup_ms > target)
    .sort((a, b) => b.startup_ms - a.startup_ms || a.id.localeCompare(b.id))
  return {
    now,
    days,
    target,
    invalidDates,
    current: summarize(current, target),
    previous: summarize(previous, target),
    releases,
    trend,
    slow,
  }
}

export type StartupReport = ReturnType<typeof startupReport>

// Only numeric aggregates leave this view. Release groups and run objects contain identifiers.
export function startupSummary({
  now,
  days,
  target,
  invalidDates,
  current,
  previous,
  trend,
}: StartupReport) {
  return {
    asOf: new Date(now).toISOString(),
    days,
    targetMs: target,
    invalidDates,
    current,
    previous,
    trend,
  }
}
