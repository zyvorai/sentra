// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import type { RunReport, SessionView } from '../api/agents'

export const actions = {
  Expired: 'Compare the deadline with startup time and time waiting for approvals.',
  Memory: 'Check memory pressure, guest limits and concurrent work.',
  Storage: 'Check free space, inodes and mount availability.',
  Authorization: 'Verify the expected identity, approved permissions and credential expiry.',
  Throttling: 'Check request quotas and overlapping retries.',
  Network: 'Check name resolution, connectivity and dependency availability.',
  Timeout: 'Compare stage durations with the configured timeouts.',
  Other: 'Inspect the run timeline and the last successful step.',
}

export type Signal = keyof typeof actions

// Only the classification crosses the boundary into the incident view.
export function signal(run: Pick<SessionView, 'status' | 'error'>): Signal {
  if (run.status === 'expired') return 'Expired'
  const message = (run.error ?? '').slice(0, 4096)
  if (/out of memory|\boom(?:kill(?:ed)?)?\b|cannot allocate memory/i.test(message)) return 'Memory'
  if (/no space left|disk full|read.only file system|\benospc\b/i.test(message)) return 'Storage'
  if (/permission denied|unauthorized|forbidden|\beacces\b|http 40[13]\b/i.test(message)) return 'Authorization'
  if (/rate.limit|too many requests|http 429\b|throttl/i.test(message)) return 'Throttling'
  if (/connection (?:refused|reset)|\bdns\b|no route to host|\beconnrefused\b/i.test(message)) return 'Network'
  if (/time[ -]?out|timed out|deadline exceeded/i.test(message)) return 'Timeout'
  return 'Other'
}

type Failure = {
  id: string
  agent: string
  version: string
  at: number
  category: Signal
  status: string
  parent: string | null
}

type Totals = { completed: number; failed: number; expired: number }
function empty(): Totals { return { completed: 0, failed: 0, expired: 0 } }

export function failureRate(totals: Totals) {
  const bad = totals.failed + totals.expired
  return bad + totals.completed ? bad / (bad + totals.completed) : null
}

export function incidents(sessions: SessionView[], end: number, minutes: number, agent = '') {
  if (!Number.isFinite(end) || !Number.isSafeInteger(minutes) || minutes <= 0) throw new Error('Invalid window')
  const span = minutes * 60000
  const start = end - span
  const current = empty()
  const previous = empty()
  const failures: Failure[] = []
  const counts = new Map<Signal, number>()
  const seen = new Set<string>()
  let invalid = 0
  for (const run of sessions) {
    if (agent && run.agent !== agent) continue
    if (run.status !== 'completed' && run.status !== 'expired' && run.status !== 'failed') continue
    const at = Date.parse(run.updated_at)
    if (!run.id || seen.has(run.id) || !Number.isFinite(at) || at > end) {
      invalid++
      continue
    }
    seen.add(run.id)
    if (at <= start - span) continue
    const totals = at > start ? current : previous
    totals[run.status]++
    if (run.status === 'completed') continue
    const category = signal(run)
    if (at <= start) {
      counts.set(category, (counts.get(category) ?? 0) + 1)
      continue
    }
    failures.push({ id: run.id, at, agent: run.agent, version: run.agent_version,
      status: run.status, parent: run.parent_session_id ?? null, category })
  }
  failures.sort((a, b) => b.at - a.at || a.id.localeCompare(b.id))
  const grouped = new Map<Signal, Failure[]>()
  for (const row of failures) {
    const group = grouped.get(row.category) ?? []
    group.push(row)
    grouped.set(row.category, group)
  }
  const groups = [...grouped].map(([category, rows]) => {
    const versions = new Map<string, { agent: string; version: string; count: number }>()
    const affected = new Set<string>()
    for (const row of rows) {
      affected.add(row.agent)
      const key = JSON.stringify([row.agent, row.version])
      const v = versions.get(key) ?? { agent: row.agent, version: row.version, count: 0 }
      v.count++
      versions.set(key, v)
    }
    return { category, rows, versions: [...versions.values()].sort((a, b) => b.count - a.count),
      affected: affected.size, prior: counts.get(category) ?? 0 }
  }).sort((a, b) => b.rows.length - a.rows.length || b.rows[0].at - a.rows[0].at)

  // Sliding five-minute window. A bucket boundary must not split a burst.
  const active = new Map<string, number>()
  let head = 0
  let burst: { first: number; last: number; agents: number; runs: number } | null = null
  for (const [index, row] of failures.entries()) {
    active.set(row.agent, (active.get(row.agent) ?? 0) + 1)
    while (failures[head].at - row.at > 300000) {
      const name = failures[head++].agent
      const remaining = active.get(name)! - 1
      if (remaining) active.set(name, remaining)
      else active.delete(name)
    }
    const runs = index - head + 1
    if (active.size >= 2 && (!burst || active.size > burst.agents || (active.size === burst.agents && runs > burst.runs))) {
      burst = { first: row.at, last: failures[head].at, agents: active.size, runs }
    }
  }
  return { start, end, current, previous, invalid, groups, burst }
}

export type Snapshot = ReturnType<typeof incidents>
export type Group = Snapshot['groups'][number]

export function handoff({ start, end, current, previous, invalid, groups, burst }: Snapshot, filtered: boolean) {
  return { schema: 'sentra.incidents.v1', startMs: start, endMs: end, scope: filtered ? 'single agent' : 'visible agents',
    current, previous, skipped: invalid, burst,
    signals: groups.map(g => ({ category: g.category, runs: g.rows.length, previous: g.prior,
      agents: g.affected, deployments: g.versions.length, nextCheck: actions[g.category] })) }
}

export const sampleSize = 12

export async function inspectFailures(group: Group, read: (id: string) => Promise<RunReport>, signal: AbortSignal) {
  const sample = group.rows.slice(0, sampleSize)
  const result = { sampled: sample.length, unavailable: 0, failedChecks: 0, openItems: 0, noChecks: 0, rollbackEntries: 0 }
  let cursor = 0
  async function worker() {
    while (!signal.aborted && cursor < sample.length) {
      const row = sample[cursor++]
      try {
        const report = await read(row.id)
        if (report.session_id !== row.id || report.agent !== row.agent || report.status !== row.status ||
          !Array.isArray(report.checked) || !Array.isArray(report.remaining) || !Array.isArray(report.rollback) ||
          report.checked.some(c => c.result !== 'passed' && c.result !== 'failed')) throw new Error('Invalid report')
        if (!report.checked.length) result.noChecks++
        result.failedChecks += report.checked.filter(c => c.result === 'failed').length
        result.openItems += report.remaining.length
        result.rollbackEntries += report.rollback.length
      } catch { result.unavailable++ }
    }
  }
  await Promise.all([worker(), worker(), worker()])
  if (signal.aborted) return null
  return result
}
