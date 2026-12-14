// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { expect, it } from 'vitest'
import type { SessionView } from '../api/agents'
import { capture, lifecycle, minute, selectEntries } from './sessionLifecycle'

const now = Date.UTC(2026, 1, 1)
const stamp = (ms: number) => new Date(now + ms).toISOString()
function row(id: string, fields: Partial<SessionView> = {}): SessionView {
  return {
    id,
    agent: 'private-agent',
    agent_version: 'private-version',
    created_at: stamp(-minute),
    updated_at: stamp(0),
    status: 'running',
    sandbox_id: 'private-sandbox',
    input: 'private-input',
    last_event_seq: 0,
    sandbox_released: false,
    ...fields,
  }
}
const analyze = (items: SessionView[]) => lifecycle(capture(items, now), undefined, '', 30)
it('includes the deadline instant and the exact upper horizon', () => {
  const r = analyze(
    [30 * minute + 1, 30 * minute, 1, 0, -1].map((t) => row(String(t), { expires_at: stamp(t) })),
  )
  expect(r.entries.map((e) => e.queue)).toEqual(['overdue', 'overdue', 'soon', 'soon', 'later'])
  expect(r.entries.map((e) => e.id)).toEqual(['-1', '0', '1', '1800000', '1800001'])
  expect(r.summary.changes).toBeNull()
})
it('includes hibernation and creation under runtime deadlines', () => {
  const r = analyze(
    ['creating', 'hibernating', 'hibernated'].map((status) =>
      row(status, { status, expires_at: stamp(-1) }),
    ),
  )
  expect(r.summary.counts.overdue).toBe(3)
})
it('prioritizes terminal release confirmation over old deadlines', () => {
  const r = analyze(
    ['completed', 'failed', 'expired', 'cancelled'].map((status, i) =>
      row(status, {
        status,
        expires_at: stamp(-1),
        sandbox_released: [true, false, undefined, false][i],
      }),
    ),
  )
  expect(r.summary.counts).toMatchObject({ released: 1, pending: 2, unknown: 1, overdue: 0 })
})
it('keeps absent deadlines distinct from malformed and inconsistent data', () => {
  const r = analyze([
    row('a'),
    row('b', { expires_at: null }),
    row('c', { expires_at: 'bad' }),
    row('d', { status: 'future' }),
    row('e', { sandbox_released: true }),
  ])
  expect(r.summary.counts).toMatchObject({ undated: 2, unknown: 3 })
  expect(selectEntries(r, 'attention', false, '')).toHaveLength(3)
})
it('counts observed transitions independently from appearance and disappearance', () => {
  const prior = capture(
    [row('a'), row('b'), row('c', { expires_at: stamp(-1) }), row('d')],
    now - minute,
  )
  const current = capture(
    [
      row('a', { status: 'completed', sandbox_released: true }),
      row('e', { status: 'failed', sandbox_released: true }),
      row('c', { expires_at: stamp(-1) }),
      row('d'),
    ],
    now,
  )
  const r = lifecycle(current, prior, '', 30)
  expect(r.summary.changes).toEqual({ appeared: 1, finished: 1, confirmed: 1, missing: 1 })
  expect(selectEntries(r, 'all', true, '').map((r) => r.id)).toEqual(['c', 'a', 'e'])
  expect(selectEntries(r, 'released', true, 'COMPLETED')[0].events).toEqual(['Finished', 'Released'])
  expect(r.entries[0].events).toEqual(['Queue changed'])
})
it('uses the same horizon for both snapshots and tracks deadline edits', () => {
  const items = [row('a', { expires_at: stamp(20 * minute) }), row('b')]
  const prior = capture(items, now - minute)
  const current = capture([items[0], row('b', { expires_at: stamp(60 * minute) })], now)
  for (const horizon of [5, 30]) {
    const r = lifecycle(current, prior, '', horizon)
    expect(selectEntries(r, 'all', true, '').map((r) => r.events)).toEqual([['Deadline changed']])
  }
})
it('scopes both snapshots and orders agents by outstanding work', () => {
  const items = [row('a', { agent: 'alpha' }), row('b', { agent: 'beta', status: 'failed' })]
  expect(analyze(items).agents.map((g) => g.agent)).toEqual(['beta', 'alpha'])
  const r = lifecycle(capture([items[0]], now), capture(items, now - 1), 'alpha', 5)
  expect(r.summary.changes?.missing).toBe(0)
  expect(r.summary.total).toBe(1)
})
it('omits payload fields from snapshots and all identifiers from exports', () => {
  const snapshot = capture([row('private-id', { error: 'private-error', user_id: 'private-user' })], now)
  expect(JSON.stringify([...snapshot.sessions.values()])).not.toMatch(
    /private-(input|error|sandbox|user)/,
  )
  expect(JSON.stringify(lifecycle(snapshot, undefined, 'private-agent', 30).summary)).not.toContain(
    'private',
  )
})
it('rejects duplicate or missing identifiers before replacing a good snapshot', () => {
  expect(() => capture([row('a'), row('a')], now)).toThrow()
  expect(() => capture([row('')], now)).toThrow()
})
