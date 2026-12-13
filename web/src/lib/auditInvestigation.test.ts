// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { expect, it } from 'vitest'
import type { AuditRow } from '../api/agents'
import {
  auditLink, auditScope, auditSlice, chainMessage, initialFilters, linkStatus, nearby, scopedRows,
  selectAudit, summary,
} from './auditInvestigation'

const id = '16c0eb3f-2b18-41c8-8f2a-1309a8bf1233'
const other = '2b1f9d60-7c3a-4e55-9a10-5d2a9b7c1e01'
const now = Date.UTC(2026,11,13)
function event(seq: number, session: string | null = id): AuditRow {
  return {
    seq, session_id: session, action: 'model.call', phase: 'Performed',
    at: new Date(now - seq * 60000).toISOString(), prev_hash: String(seq - 1), hash: String(seq),
  }
}

it('allows an all-session request only for an admin without an explicit scope', () => {
  expect(auditScope(true, null)).toBe('all')
  expect(auditScope(false, null)).toBeNull()
  for (const raw of ['', 'all', '../bad', id + '?x=2']) {
    expect(auditScope(true, raw)).toBeNull()
    expect(auditScope(false, raw)).toBeNull()
  }
  expect(auditScope(false, id.toUpperCase())).toBe(id)
  expect(auditLink('a&b')).toBe('/app/agent-audit?session_id=a%26b')
})

it('rejects mismatched scoped responses, including unowned global rows', () => {
  const mixed = [event(1), event(2,other), event(3,null)]
  expect(() => scopedRows(mixed, id)).toThrow(/selected run/)
  expect(() => scopedRows([event(3,null)], id)).toThrow()
  expect(scopedRows(mixed, 'all').map(r => r.seq)).toEqual([3,2,1])
  expect(mixed[0].seq).toBe(1)
})

it('exposes all 500 entries once across pages and clamps after filtering', () => {
  const rows = scopedRows(Array.from({ length: 500 }, (_,i) => event(i+1)), id)
  const pages = Array.from({ length: 10 }, (_,i) => auditSlice(rows,i+1))
  expect(pages.flatMap(p => p.items)).toEqual(rows)
  expect(auditSlice(rows.slice(0,51), 10)).toMatchObject({ current: 2, pages: 2, items: [rows[50]] })
  expect(auditSlice([], 0)).toEqual({ current: 1, pages: 1, items: [] })
})

it('combines exact action, phase, search and a fixed inclusive time window', () => {
  const rows = [event(16), event(15), event(2), event(-1), { ...event(1), at: 'bad' }]
  const filters = { query: 'MODEL', phase: 'performed', action: 'model.call', minutes: 15, oldest: true }
  expect(selectAudit(rows, filters, now).map(r => r.seq)).toEqual([2,15])
  expect(selectAudit(rows, { ...filters, action: 'model' }, now)).toEqual([])
  expect(selectAudit(rows, initialFilters, now)).toEqual(rows)
})

it('looks up context only within the selected run, in sequence order', () => {
  const rows = [event(9), event(8), event(7), event(6,other), event(5), event(4), event(3), event(2)]
  expect(nearby(rows,event(5)).map(r => r.seq)).toEqual([3,4,5,7,8])
  expect(nearby(rows,event(5,null))).toEqual([])
  expect(nearby(rows,event(1))).toEqual([])
})

it('distinguishes gaps and missing hashes from mismatches', () => {
  expect(linkStatus(event(5),event(4))).toMatch(/matches/)
  expect(linkStatus(event(5),event(2))).toMatch(/unavailable/)
  expect(linkStatus(event(5))).toMatch(/unavailable/)
  expect(linkStatus({ ...event(5), prev_hash: 'other' },event(4))).toMatch(/mismatch/)
})

it('handles hidden global counts, broken chain and missing verdicts', () => {
  expect(chainMessage({ chain_ok: true })).toMatch(/global/)
  expect(chainMessage({ chain_ok: false, broken_at: 45 })).toMatch(/45/)
  expect(chainMessage(undefined)).toMatch(/unavailable/)
})

it('counts distinct runs, failures, denials and actions across filtered results', () => {
  const rows = [event(1), { ...event(2), phase: 'FAILED' }, { ...event(3,null), phase: 'Denied', action: 'tool' }]
  expect(summary(rows)).toEqual({ sessions: 1, denied: 1, failed: 1, actions: [['model.call',2],['tool',1]] })
})
