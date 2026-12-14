// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { it, expect } from 'vitest'
import type { ApprovalItem, SessionView } from '../api/agents'
import { snapshot, workload, type Scope } from './approvalWorkload'
const now = Date.UTC(2026, 1, 1)
const min = 60000
const day = 1440 * min
const at = (offset: number) => new Date(now + offset).toISOString()
const scope: Scope = { days: 1, targetMinutes: 60, horizonMinutes: 15, agent: '', kind: '' }
function request(id: string, fields: Partial<ApprovalItem> = {}): ApprovalItem {
  return {
    id,
    session_id: 'private-session',
    kind: 'egress',
    prompt: 'sensitive-prompt',
    created_at: at(-min),
    status: 'pending',
    ...fields,
  }
}
function run(fields: Partial<SessionView> = {}): SessionView {
  return {
    id: 'private-session',
    agent: 'private-agent',
    agent_version: '1',
    status: 'running',
    sandbox_id: 's',
    last_event_seq: 1,
    created_at: at(-day),
    updated_at: at(0),
    ...fields,
  }
}
function change(offset: number) {
  return request('private-change', {
    kind: 'changeset',
    planned_action: { changeset_id: 'private', expires_at: (now + offset) / 1000 },
  })
}
it('uses the earlier valid deadline and treats the boundary as past due', () => {
  const rows = [change(0), change(20 * min), request('third')]
  const r = workload(snapshot(rows, [run({ expires_at: at(15 * min) })], now), scope)
  expect(r.pending.map((p) => p.deadline?.source)).toEqual(['Changeset', 'Session', 'Session'])
  expect(r.summary.counts).toMatchObject({ past: 1, soon: 2 })
})
it('prioritizes ended runs while counting old requests outside the activity window', () => {
  const data = snapshot(
    [request('a', { created_at: at(-3 * day) })],
    [run({ status: 'expired', expires_at: at(-min) })],
    now,
  )
  const r = workload(data, scope)
  expect(r.summary).toMatchObject({
    waiting: 1,
    late: 1,
    current: { arrivals: 0 },
    counts: { closed: 1, past: 0 },
  })
  expect(r.groups[0]).toMatchObject({ late: 1, oldest: 3 * day, urgent: 0 })
})
it('does not invent ages for invalid or future records', () => {
  const r = workload(
    snapshot(
      ['invalid', at(1), at(-60 * min), at(0)].map((created_at, i) =>
        request(String(i), { created_at }),
      ),
      [],
      now,
    ),
    scope,
  )
  expect(r.summary.counts).toMatchObject({ unknown: 2, late: 1, waiting: 1 })
  expect(r.summary.current.arrivals).toBe(2)
})
it('counts arrivals and outcomes independently at adjacent boundaries', () => {
  const data = snapshot(
    [
      request('a', { created_at: at(-2 * day), decided_at: at(-day), status: 'approved' }),
      request('b', { created_at: at(-day), decided_at: at(0), status: 'denied' }),
      request('c', { created_at: at(-day - 1), decided_at: at(-day - 1), status: 'expired' }),
    ],
    [],
    now,
  )
  const { current, previous, trend } = workload(data, scope).summary
  expect(current).toMatchObject({ arrivals: 1, approved: 1, denied: 1, expired: 0, samples: 2 })
  expect(previous).toMatchObject({ arrivals: 2, approved: 0, expired: 1, samples: 0 })
  expect(trend).toHaveLength(24)
  expect(trend[0].approved).toBe(1)
  expect(trend[23].denied).toBe(1)
})
it('excludes expiration and reversed times from latency and separates apply errors', () => {
  const items = [0, 1, 60, 120].map((m, i) =>
    request(String(i), {
      created_at: at(-m * min),
      decided_at: at(0),
      status: 'approved',
      apply_error: i === 1 ? 'sensitive-error' : null,
    }),
  )
  items.push(
    request('expired', { status: 'expired', decided_at: at(0) }),
    request('reversed', { status: 'denied', decided_at: at(-2 * min) }),
    request('future', { status: 'approved', decided_at: at(1) }),
  )
  const r = workload(snapshot(items, [], now), scope)
  expect(r.summary.current).toMatchObject({
    samples: 4,
    within: 2,
    p50: min,
    p95: 120 * min,
    failed: 1,
    denied: 1,
  })
  expect(r.summary.undated).toBe(1)
  expect(r.failures.map((r) => r.id)).toEqual(['1'])
})
it('supports unmatched sessions and filters both pending requests and outcomes', () => {
  const data = snapshot([request('a'), request('b', { session_id: 'missing' }), change(0)], [run()], now)
  expect(workload(data, { ...scope, agent: null }).pending.map((r) => r.id)).toEqual(['b'])
  const r = workload(data, { ...scope, agent: 'private-agent', kind: 'egress' })
  expect(r.pending.map((r) => r.id)).toEqual(['a'])
  expect(r.summary.current.arrivals).toBe(1)
})
it('continues with changeset deadlines during a session lookup failure', () => {
  const r = workload(snapshot([change(min)], null, now), scope)
  expect(r.summary).toMatchObject({ partial: true, unmatched: 1, counts: { soon: 1 } })
})
it('discards reviewer data and exports only aggregates', () => {
  const data = snapshot(
    [
      request('private-id', {
        kind: 'private-kind',
        comment: 'sensitive-note',
        decided_by: 'sensitive-person',
      }),
      change(min),
    ],
    [run()],
    now,
  )
  expect(JSON.stringify(data)).not.toMatch(/sensitive|planned_action/)
  expect(JSON.stringify(workload(data, scope).summary)).not.toContain('private')
})
