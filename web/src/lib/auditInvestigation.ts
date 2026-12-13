// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import type { AuditPage, AuditRow } from '../api/agents'
import { filterAudit } from './governance'

export const windowSize = 500
export const pageSize = 50
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// Never turn a malformed deep link into a request for all sessions.
export function auditScope(admin: boolean, session: string | null) {
  if (session === null) return admin ? 'all' : null
  return uuid.test(session) ? session.toLowerCase() : null
}

export function auditLink(session: string) {
  return '/app/agent-audit?session_id=' + encodeURIComponent(session)
}

export function scopedRows(items: AuditRow[], scope: string) {
  if (scope !== 'all' && (!uuid.test(scope) || items.some(r => r.session_id?.toLowerCase() !== scope.toLowerCase()))) {
    throw new Error('The journal response did not match the selected run.')
  }
  return [...items].sort((a, b) => b.seq - a.seq)
}

export interface AuditFilters {
  query: string
  phase: string
  action: string
  minutes: number
  oldest: boolean
}
export const initialFilters: AuditFilters = { query: '', phase: '', action: '', minutes: 0, oldest: false }

export function selectAudit(rows: AuditRow[], filters: AuditFilters, fetchedAt: number) {
  const from = fetchedAt - filters.minutes * 60000
  const matches = filterAudit(rows, filters).filter(r => {
    if (filters.action && r.action !== filters.action) return false
    if (!filters.minutes) return true
    const time = Date.parse(r.at)
    return time >= from && time <= fetchedAt
  })
  return filters.oldest ? matches.reverse() : matches
}

export function auditSlice(rows: AuditRow[], requested: number) {
  const pages = Math.max(1, Math.ceil(rows.length / pageSize))
  const current = Math.min(pages, Math.max(1, requested))
  const start = (current - 1) * pageSize
  return { current, pages, items: rows.slice(start, start + pageSize) }
}

export function nearby(rows: AuditRow[], selected: AuditRow) {
  if (!selected.session_id) return []
  const run = rows.filter(r => r.session_id === selected.session_id).sort((a,b) => a.seq - b.seq)
  const index = run.findIndex(r => r.seq === selected.seq)
  return index === -1 ? [] : run.slice(Math.max(0, index - 2), index + 3)
}

export function chainMessage(chain: Partial<AuditPage['chain']> | undefined) {
  if (typeof chain?.chain_ok !== 'boolean') return 'Chain verification unavailable.'
  if (!chain.chain_ok) return chain.broken_at == null
    ? 'The runtime reported a broken journal chain.'
    : 'The runtime reported a broken chain at entry ' + chain.broken_at + '.'
  const count = typeof chain.entries === 'number' ? ' · ' + chain.entries.toLocaleString() + ' total entries' : ''
  return 'Runtime verified the global journal chain' + count + '.'
}

// A session view skips other sessions. Only adjacent global sequences
// have hashes that can be compared directly.
export function linkStatus(row: AuditRow, previous?: AuditRow) {
  if (!previous || previous.seq + 1 !== row.seq || !previous.hash || !row.prev_hash) {
    return 'Adjacent hash comparison unavailable in this window.'
  }
  return previous.hash === row.prev_hash ? 'Previous hash matches the adjacent entry.' : 'Adjacent hash mismatch.'
}

export function summary(rows: AuditRow[]) {
  const actions = new Map<string, number>()
  const sessions = new Set<string>()
  let failed = 0
  let denied = 0
  for (const row of rows) {
    if (row.session_id) sessions.add(row.session_id)
    actions.set(row.action, (actions.get(row.action) ?? 0) + 1)
    if (row.phase.toLowerCase() === 'failed') failed++
    if (row.phase.toLowerCase() === 'denied') denied++
  }
  return {
    failed, denied, sessions: sessions.size,
    actions: [...actions.entries()].sort(([a,x],[b,y]) => y - x || a.localeCompare(b)),
  }
}
