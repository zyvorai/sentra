// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { expect, it } from 'vitest'
import type { ApprovalItem } from '../api/agents'
import { buildInbox } from './governance'
import { checkReview, elapsed, emptyFilter, filterQueue, queueStats, sameRequest } from './approvalReview'

const now = Date.UTC(2026, 11, 13)
const ago = (ms: number) => new Date(now - ms).toISOString()
const request: ApprovalItem = {
  id: 'abc', session_id: 's1', subject: 'Invoice', prompt: 'Send report?',
  kind: 'egress', status: 'pending', created_at: ago(3600000),
  preview: { kind: 'mail', fields: [{ label: 'To', value: 'private-recipient' }] },
}
const closed = (id: string, status: string, ms: number): ApprovalItem => ({
  ...request, id, status, created_at: ago(ms), decided_at: ago(0),
})

it('finds older decisions before display pagination without changing compact inbox defaults', () => {
  const all = Array.from({ length: 90 }, (_,i) => ({
    ...closed(String(i),'approved',10000), decided_at: ago(i), comment: 'reason-' + i,
  }))
  expect(buildInbox(all, [], now).decided).toHaveLength(50)
  const history = buildInbox(all, [], now, all.length).decided
  expect(filterQueue(history, { ...emptyFilter, query: 'REASON-89' })[0].approval.id).toBe('89')
})

it('combines normalized query, agent, kind and overdue filters without indexing previews', () => {
  const pending = buildInbox([request], [], now).pending.map(item => ({ ...item, agent: 'billing' }))
  const filter = { query: 'ＩＮＶＯＩＣＥ', agent: 'billing', kind: 'egress', state: 'overdue' }
  expect(filterQueue(pending, filter)).toHaveLength(1)
  for (const change of [{ query: 'private-recipient' }, { agent: 'other' }, { kind: 'changeset' }, { state: 'approved' }]) {
    expect(filterQueue(pending, { ...filter, ...change })).toHaveLength(0)
  }
})

it('counts failed applies separately and excludes expired and invalid decisions from latency', () => {
  const all = [request, { ...closed('b','approved',200), apply_error: 'failed' },
    closed('c','denied',400), closed('d','expired',9000), closed('e','approved',-10)]
  const { pending, decided } = buildInbox(all, [], now)
  expect(queueStats(pending, decided)).toEqual({ median: 300, samples: 2, expired: 1, overdue: 1, failed: 1 })
  expect(filterQueue(decided, { ...emptyFilter, state: 'apply-error' })[0].approval.id).toBe('b')
})

it('keeps unknown times separate from a real zero wait', () => {
  expect(elapsed(request)).toBeNull()
  expect(elapsed(closed('a','approved',0))).toBe(0)
  const { pending } = buildInbox([{ ...request, created_at: 'bad' }], [], now)
  expect(pending[0].overdue).toBe(false)
  expect(queueStats([], []).median).toBeNull()
})

it('detects changed review context, resolved requests and missing records', () => {
  expect(sameRequest(request, structuredClone(request))).toBe(true)
  expect(sameRequest(request, undefined)).toBe(false)
  for (const change of [{ status: 'denied' }, { session_id: 'other' }, { prompt: 'changed' },
    { preview: null }, { subject: 'new' }, { broker_held: true }, { planned_action: { id: 2 } }]) {
    expect(() => checkReview(request, { ...request, ...change }, null, null, 'approved', now)).toThrow(/changed/)
  }
})

it('checks fallback change details and expiry immediately before submission', () => {
  const change = { ...request, kind: 'changeset' }
  const action = { changeset_id: 'c1', expires_at: now / 1000 + 2 }
  expect(() => checkReview(change, change, action, action, 'approved', now)).not.toThrow()
  expect(() => checkReview(change, change, action, { ...action, command: 'other' }, 'approved', now)).toThrow(/changed/)
  expect(() => checkReview(change, change, action, action, 'approved', now + 2000)).toThrow(/expired/)
  expect(() => checkReview(change, change, null, null, 'approved', now)).toThrow(/unavailable/)
  expect(() => checkReview(change, change, null, null, 'denied', now)).not.toThrow()
})
