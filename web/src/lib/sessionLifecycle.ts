// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import type { SessionView } from '../api/agents'
import { TERMINAL } from './agentOverview'

const active = ['creating', 'running', 'hibernating', 'hibernated']
export const queues = {
  overdue: 'Past deadline',
  soon: 'Due soon',
  pending: 'Release pending',
  unknown: 'Unknown state',
  undated: 'No deadline',
  later: 'Due later',
  released: 'Release confirmed',
}
export type Queue = keyof typeof queues
export const queueKeys = Object.keys(queues) as Queue[]
export const minute = 60000

// Keep only fields used by the watch and its in-memory comparison.
export function capture(items: SessionView[], at: number) {
  const sessions = new Map<string, Entry>()
  for (const row of items) {
    if (
      !row ||
      typeof row.id !== 'string' ||
      !row.id ||
      sessions.has(row.id) ||
      typeof row.agent !== 'string' ||
      typeof row.agent_version !== 'string' ||
      typeof row.status !== 'string'
    )
      throw new Error('Invalid session list')
    const { id, agent, agent_version: version, status, sandbox_released: released } = row
    const deadline =
      row.expires_at == null
        ? null
        : typeof row.expires_at === 'string'
          ? Date.parse(row.expires_at)
          : NaN
    const updated = typeof row.updated_at === 'string' ? Date.parse(row.updated_at) : NaN
    sessions.set(id, { id, agent, version, status, released, deadline, updated })
  }
  return { sessions, at }
}

interface Entry {
  id: string
  agent: string
  version: string
  status: string
  released?: boolean
  deadline: number | null
  updated: number
}
export type Snapshot = ReturnType<typeof capture>

function classify(row: Entry, at: number, horizon: number): Queue {
  if (TERMINAL.includes(row.status)) {
    if (row.released === true) return 'released'
    if (row.released === false) return 'pending'
    return 'unknown'
  }
  if (!active.includes(row.status) || row.released === true) return 'unknown'
  if (row.deadline === null) return 'undated'
  if (!Number.isFinite(row.deadline)) return 'unknown'
  if (row.deadline <= at) return 'overdue'
  return row.deadline <= at + horizon * minute ? 'soon' : 'later'
}

function tally() {
  return { overdue: 0, soon: 0, pending: 0, unknown: 0, undated: 0, later: 0, released: 0 }
}
type Counts = ReturnType<typeof tally>
function priority(row: Entry, queue: Queue) {
  const t = queue === 'soon' || queue === 'overdue' || queue === 'later' ? row.deadline : row.updated
  return t !== null && Number.isFinite(t) ? t : Infinity
}

export function lifecycle(
  current: Snapshot,
  previous: Snapshot | undefined,
  agent: string,
  horizon: number,
) {
  const counts = tally()
  const groups = new Map<string, { agent: string; counts: Counts; total: number }>()
  const changes = { appeared: 0, finished: 0, confirmed: 0, missing: 0 }
  const entries = []
  for (const row of current.sessions.values()) {
    if (agent && agent !== row.agent) continue
    const queue = classify(row, current.at, horizon)
    counts[queue]++
    const group = groups.get(row.agent) ?? { agent: row.agent, counts: tally(), total: 0 }
    group.counts[queue]++
    group.total++
    groups.set(row.agent, group)

    const before = previous?.sessions.get(row.id)
    const events: string[] = []
    if (previous && !before) {
      changes.appeared++
      events.push('Newly visible')
    } else if (before && previous) {
      if (active.includes(before.status) && TERMINAL.includes(row.status)) {
        changes.finished++
        events.push('Finished')
      } else if (before.status !== row.status) events.push('Status changed')
      if (before.released === false && row.released === true) {
        changes.confirmed++
        events.push('Released')
      }
      if (!Object.is(before.deadline, row.deadline)) events.push('Deadline changed')
      if (!events.length && classify(before, previous.at, horizon) !== queue)
        events.push('Queue changed')
    }
    entries.push({ ...row, queue, events })
  }
  if (previous)
    for (const row of previous.sessions.values()) {
      if ((!agent || row.agent === agent) && !current.sessions.has(row.id)) changes.missing++
    }
  entries.sort(
    (a, b) =>
      queueKeys.indexOf(a.queue) - queueKeys.indexOf(b.queue) ||
      priority(a, a.queue) - priority(b, b.queue) ||
      a.id.localeCompare(b.id),
  )
  const risk = (c: Counts) => c.overdue + c.soon + c.pending
  const agents = [...groups.values()].sort(
    (a, b) => risk(b.counts) - risk(a.counts) || a.agent.localeCompare(b.agent),
  )
  const summary = {
    asOf: new Date(current.at).toISOString(),
    horizonMinutes: horizon,
    counts,
    total: entries.length,
    previousAsOf: previous ? new Date(previous.at).toISOString() : null,
    changes: previous ? changes : null,
  }
  return { summary, entries, agents }
}
export type Watch = ReturnType<typeof lifecycle>

export function selectEntries(
  watch: Watch,
  queue: Queue | 'all' | 'attention',
  changed: boolean,
  search: string,
) {
  const match = search.trim().toLowerCase()
  return watch.entries.filter((row) => {
    if (changed && !row.events.length) return false
    if (queue === 'attention') {
      if (!['overdue', 'soon', 'pending', 'unknown'].includes(row.queue)) return false
    } else if (queue !== 'all' && queue !== row.queue) return false
    return (
      !match ||
      [row.id, row.agent, row.version, row.status].some((value) => value.toLowerCase().includes(match))
    )
  })
}
