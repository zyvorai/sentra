// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import type { AgentRecord, RunReport, SessionView } from '../api/agents'
import { finished, proposal } from './operationsLab'

export const assignments = {
  diagnosis: 'Identify likely causes, missing evidence and safe diagnostic steps.',
  recovery: 'Propose a reversible recovery plan with abort criteria and verification steps.',
  verification: 'Review the proposed outcome independently and identify unchecked assumptions.',
  review: 'Prepare a concise decision brief listing uncertainties and next steps.',
}

export type Assignment = keyof typeof assignments
export const queues = {
  waiting: 'Waiting for input', overdue: 'Past deadline', quiet: 'No update for 15 min',
  failed: 'Failed or expired', active: 'In progress', cancelled: 'Cancelled', completed: 'Completed',
}

const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const idPattern = new RegExp('^' + uuid + '$')
const marker = new RegExp('^handoff:(' + uuid + '):([a-z]+):[0-9a-f]{32}$')

export function evidenceCounts(source: SessionView, report: RunReport) {
  if (report.session_id !== source.id || report.agent !== source.agent || report.status !== source.status ||
    !Array.isArray(report.checked) || !Array.isArray(report.remaining) || !Array.isArray(report.not_checked) ||
    !Array.isArray(report.rollback) || report.checked.some(c => !['passed', 'failed'].includes(c.result))) {
    throw new Error('Cannot match the host report to this run.')
  }
  return {
    passed: report.checked.filter(row => row.result === 'passed').length,
    failed: report.checked.filter(row => row.result === 'failed').length,
    unchecked: report.not_checked.length,
    remaining: report.remaining.length,
    rollbackEntries: report.rollback.length,
  }
}

export function prepareHandoff(source: SessionView, target: AgentRecord, assignment: Assignment,
  brief: string, nonce: string, report?: RunReport) {
  if (!finished(source.status) || !idPattern.test(source.id) || source.agent === target.name ||
    !target.name.trim() || !Object.hasOwn(assignments, assignment) || !/^[a-f0-9]{32}$/.test(nonce)) {
    throw new Error('Select a finished source and a different deployment.')
  }
  if (!brief.trim() || brief.length > 4000) throw new Error('Enter a brief of up to 4,000 characters.')
  const input = {
    objective: brief.trim(), assignment: assignments[assignment],
    constraint: 'Provide advice only. Do not make changes or contact external systems.',
    ...(report ? { sourceStatus: source.status, hostCounts: evidenceCounts(source, report) } : {}),
  }
  const ticket = proposal(target, nonce, 0, input)
  ticket.request.request_id = ['handoff', source.id, assignment, nonce].join(':')
  return ticket
}

export function unchanged(before: Pick<SessionView, 'id' | 'agent' | 'agent_version' | 'user_id' | 'status' | 'updated_at' | 'last_event_seq'>, current: SessionView) {
  return before.id === current.id && before.agent === current.agent && before.agent_version === current.agent_version &&
    before.status === current.status && finished(current.status) && before.user_id === current.user_id &&
    before.updated_at === current.updated_at && before.last_event_seq === current.last_event_seq
}

function queue(run: SessionView, now: number): keyof typeof queues {
  if (run.status === 'failed' || run.status === 'expired') return 'failed'
  if (run.status === 'cancelled' || run.status === 'completed') return run.status
  if (Date.parse(run.expires_at ?? '') <= now) return 'overdue'
  if (run.status === 'running' && run.waiting) return 'waiting'
  if (run.status === 'running' && now - Date.parse(run.updated_at) >= 900000) return 'quiet'
  return 'active'
}

// The marker supports navigation only. Never consult a source outside the visible session list.
export function handoffs(sessions: SessionView[], now: number) {
  const byId = new Map(sessions.map(run => [run.id, run]))
  const rows = []
  for (const run of byId.values()) {
    const parsed = marker.exec(run.request_id ?? '')
    if (!parsed || !Object.hasOwn(assignments, parsed[2]) || run.id === parsed[1]) continue
    const candidate = byId.get(parsed[1])
    const source = candidate && finished(candidate.status) && candidate.agent !== run.agent ? candidate : undefined
    rows.push({
      id: run.id, agent: run.agent, version: run.agent_version, status: run.status, updated: run.updated_at,
      assignment: parsed[2] as Assignment, queue: queue(run, now),
      source: source ? { id: source.id, agent: source.agent } : null,
    })
  }
  const order = Object.keys(queues)
  return rows.sort((a, b) => order.indexOf(a.queue) - order.indexOf(b.queue) ||
    Date.parse(b.updated) - Date.parse(a.updated) || a.id.localeCompare(b.id))
}

export function workload(rows: ReturnType<typeof handoffs>) {
  return {
    total: rows.length,
    unavailableSources: rows.filter(row => !row.source).length,
    queues: Object.fromEntries(Object.keys(queues).map(q => [q, rows.filter(row => row.queue === q).length])),
    assignments: Object.fromEntries(Object.keys(assignments).map(a => [a, rows.filter(row => row.assignment === a).length])),
  }
}
