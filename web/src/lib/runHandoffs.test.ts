// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { expect, it } from 'vitest'
import type { AgentRecord, RunReport, SessionView } from '../api/agents'
import { handoffs, prepareHandoff, unchanged, workload } from './runHandoffs'

const source = {
  id: '12345678-abcd-1234-aaaa-123456789012', agent: 'original', status: 'completed',
  input: { secret: 'private-data' }, error: 'private-error', user_id: 'private-user', agent_version: 'old',
} as SessionView
const target = { name: 'specialist', version: 'a'.repeat(12), digest_sha256: 'a'.repeat(64) } as AgentRecord
const report = { session_id: source.id, agent: source.agent, status: source.status, generated_at: '', did: [],
  checked: [{ check: 'private-result', source: 'host', result: 'passed' }],
  not_checked: ['private-text'], remaining: [{ what: 'private-task' }], rollback: [] } satisfies RunReport
const nonce = 'b'.repeat(32)
const make = (run = source, recipient = target, brief = 'Review this', host?: RunReport) =>
  prepareHandoff(run, recipient, 'verification', brief, nonce, host)

it('starts an independent deployment-pinned run without copying private fields', () => {
  const ticket = make()
  expect(ticket.expected_digest_sha256).toBe(target.digest_sha256)
  expect(ticket.request.start_policy).toBe('cold-only')
  expect(ticket.request.request_id).toMatch(/^[a-z0-9:-]{1,128}$/)
  expect(ticket.request).not.toHaveProperty('rerun_of')
  expect(ticket.request.input).not.toHaveProperty('hostCounts')
  expect(JSON.stringify(ticket)).not.toMatch(/private|original/)
})

it('shares only counts from an explicitly requested matching report', () => {
  const ticket = make(source, target, 'diagnose', report)
  expect(ticket.request.input).toMatchObject({ sourceStatus: 'completed',
    hostCounts: { passed: 1, failed: 0, unchecked: 1, remaining: 1, rollbackEntries: 0 } })
  expect(JSON.stringify(ticket)).not.toContain('private')
  for (const change of [{ session_id: 'wrong' }, { agent: 'other' }, { status: 'failed' }])
    expect(() => make(source, target, 'diagnose', { ...report, ...change })).toThrow()
})

it('blocks invalid source, assignment inputs and deployment drift', () => {
  for (const change of [{ status: 'running' }, { agent: target.name }, { id: 'bad' }])
    expect(() => make({ ...source, ...change })).toThrow()
  for (const text of [' ', 'a'.repeat(4001)]) expect(() => make(source, target, text)).toThrow()
  expect(() => make(source, { ...target, version: 'changed' })).toThrow()
  expect(() => prepareHandoff(source, target, 'review', 'brief', 'bad')).toThrow()
})

it('requires source identity, ownership and revision to remain stable', () => {
  expect(unchanged(source, { ...source })).toBe(true)
  for (const change of [{ id: 'wrong' }, { agent: 'other' }, { agent_version: 'new' },
    { user_id: 'other' }, { status: 'failed' }, { updated_at: 'new' }, { last_event_seq: 2 }]) {
    expect(unchanged(source, { ...source, ...change })).toBe(false)
  }
})

const now = Date.parse('2026-12-19T00:00:00Z')
function run(id: string, patch: Partial<SessionView> = {}): SessionView {
  return { ...source, id, agent: target.name, status: 'running', request_id: make().request.request_id,
    updated_at: new Date(now).toISOString(), ...patch }
}

it('classifies blocked work with terminal states ahead of stale flags', () => {
  const rows = handoffs([source, run('a', { waiting: true }), run('b', { status: 'expired', waiting: true }),
    run('c', { updated_at: new Date(now - 900000).toISOString() }),
    run('d', { waiting: true, expires_at: new Date(now).toISOString() }),
    run('e'), run('f', { status: 'cancelled' }), run('g', { status: 'completed' })], now)
  expect(rows.map(r => r.queue)).toEqual(['waiting', 'overdue', 'quiet', 'failed', 'active', 'cancelled', 'completed'])
  expect(rows[0].source?.id).toBe(source.id)
  expect(workload(rows).assignments.verification).toBe(7)
  expect(JSON.stringify(workload(rows))).not.toMatch(/private|original|specialist|12345678/)
})

it('only links visible source runs and ignores malformed, duplicate or circular markers', () => {
  const a = run('a')
  const rows = handoffs([a, a, run(source.id), run('bad', { request_id: 'lab:test' }),
    run('x', { request_id: a.request_id!.replace('verification', 'constructor') })], now)
  expect(rows).toHaveLength(1)
  expect(rows[0].source).toBeNull()
  expect(JSON.stringify(rows)).not.toContain(source.id)
  expect(workload(rows).unavailableSources).toBe(1)
})
