// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import type { ApprovalItem } from '../api/agents'
import type { InboxItem } from './governance'
import { secondsUntilExpiry, summarizeChangeset } from './changeset'

export interface QueueFilter {
  query: string
  agent: string
  kind: string
  state: string
}

export const emptyFilter: QueueFilter = { query: '', agent: '', kind: '', state: '' }

export function filterQueue(list: InboxItem[], f: QueueFilter) {
  const q = f.query.trim().normalize('NFKC').toLowerCase()
  return list.filter(({ approval: a, agent, overdue }) => {
    if (f.agent && agent !== f.agent) return false
    if (f.kind && a.kind !== f.kind) return false
    if (f.state === 'overdue' ? !overdue : f.state === 'apply-error' ? !a.apply_error : f.state && a.status !== f.state) return false
    return !q || [a.id, a.session_id, agent, a.kind, a.subject, a.prompt, a.comment, a.decided_by]
      .some(v => v?.normalize('NFKC').toLowerCase().includes(q))
  })
}

export function elapsed(a: ApprovalItem) {
  const ms = Date.parse(a.decided_at ?? '') - Date.parse(a.created_at)
  return Number.isFinite(ms) && ms >= 0 ? ms : null
}

// Exclude expired requests from human/policy decision latency.
export function queueStats(pending: InboxItem[], history: InboxItem[]) {
  const times = history.flatMap(({ approval: a }) => {
    const ms = elapsed(a)
    return ms !== null && ['approved','denied'].includes(a.status) ? [ms] : []
  }).sort((a,b) => a-b)
  const mid = Math.floor(times.length / 2)
  return {
    overdue: pending.filter(r => r.overdue).length,
    failed: history.filter(r => r.approval.apply_error).length,
    expired: history.filter(r => r.approval.status === 'expired').length,
    median: times.length ? (times[mid] + times[Math.floor((times.length - 1) / 2)]) / 2 : null,
    samples: times.length,
  }
}

export function sameRequest(a: ApprovalItem, b: ApprovalItem | undefined) {
  if (!b || a.status !== 'pending' || b.status !== 'pending') return false
  const identity = (r: ApprovalItem) => JSON.stringify([
    r.id, r.session_id, r.kind, r.subject, r.prompt, r.created_at, r.planned_action, r.preview, r.broker_held,
  ])
  return identity(a) === identity(b)
}

export function checkReview(original: ApprovalItem, fresh: ApprovalItem | undefined, planned: unknown,
  latest: unknown, decision: 'approved' | 'denied', now: number) {
  if (!sameRequest(original, fresh) || JSON.stringify(planned) !== JSON.stringify(latest)) {
    throw new Error('The request changed or was already decided. Refresh and review it again.')
  }
  if (original.kind !== 'changeset') return
  const changes = summarizeChangeset(latest)
  if (!changes && decision === 'approved') throw new Error('File changes are unavailable. Reopen the review to retry.')
  if (changes && secondsUntilExpiry(changes, now) === 0) throw new Error('This changeset has expired.')
}
