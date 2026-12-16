// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import { listApprovals, listSessions, type ApprovalItem, type SessionView } from '../api/agents'
import { buildInbox, type InboxItem } from '../lib/governance'
import { elapsed, emptyFilter, filterQueue, queueStats, type QueueFilter } from '../lib/approvalReview'
import { formatDuration } from '../lib/runTrace'
import { formatUserError } from '../utils/apiError'
import { Notice, Pill, Segmented, toneOfStatus } from '../components/ui'
import ApprovalReview from './ApprovalReview'
import SecondOpinionNote from './SecondOpinion'
import '../styles/approvalQueue.css'

type Tab = 'pending' | 'decided'
const batch = 25

function RunLink({ item }: { item: InboxItem }) {
  return <Link to={'/app/runs/' + encodeURIComponent(item.approval.session_id)} className="auth-link">
    {item.agent || 'View run'}
  </Link>
}

function ApprovalCard({ item, refresh }: { item: InboxItem; refresh: () => Promise<void> }) {
  const [open, toggle] = useState(false)
  const a = item.approval
  return <li className="glass-panel sn-appr" data-overdue={item.overdue || undefined}>
    <div className="sn-appr-head">
      <div className="sn-appr-main">
        <strong>{a.subject || a.kind}</strong>
        <span>{a.prompt}</span>
        <span className="sn-appr-meta">
          <RunLink item={item} /> · {a.kind} · {Number.isFinite(Date.parse(a.created_at)) ?
            'waiting ' + formatDuration(item.waitingMs) : 'wait unknown'}
          {item.overdue && ' · overdue'}
        </span>
        <SecondOpinionNote approvalId={a.id} />
      </div>
      <button className="zf-btn zf-btn-ghost" onClick={() => toggle(!open)} aria-expanded={open}>
        {open ? 'Close review' : 'Review'}
      </button>
    </div>
    {open && <ApprovalReview approval={a} refresh={refresh} />}
  </li>
}

function History({ items }: { items: InboxItem[] }) {
  return <ul className="sn-appr-list">
    {items.map(item => {
      const a = item.approval
      const ms = elapsed(a)
      return <li key={a.id} className="glass-panel sn-appr">
        <div className="sn-appr-head">
          <div className="sn-appr-main">
            <strong>{a.subject || a.kind}</strong>
            <span>{a.prompt}</span>
            <span className="sn-appr-meta"><RunLink item={item} /> · {a.kind}
              {a.decided_at && ' · ' + new Date(a.decided_at).toLocaleString()}
              {ms !== null && ' · elapsed ' + formatDuration(ms)}
            </span>
          </div>
          <Pill tone={toneOfStatus(a.status)}>{a.status}</Pill>
        </div>
        {a.apply_error && <p className="aq-failure">Change not applied · {a.apply_error}</p>}
        <details>
          <summary>Decision details</summary>
          <p>Request {a.id}</p>
          <p>Requested {new Date(a.created_at).toLocaleString()}</p>
          {a.decided_by && <p>Decided by {a.decided_by}</p>}
          {a.grant_scope && <p>Grant scope · {a.grant_scope}</p>}
          <p>{a.comment || 'No comment recorded.'}</p>
        </details>
      </li>
    })}
  </ul>
}

export default function Approvals() {
  const [params] = useSearchParams()
  const focus = params.get('request')
  const [approvals, setApprovals] = useState<ApprovalItem[]>([])
  const [sessions, setSessions] = useState<SessionView[]>([])
  const [error, setError] = useState<string | null>(null)
  const [missingNames, setMissingNames] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const [tab, setTab] = useState<Tab>('pending')
  const [filters, setFilters] = useState(emptyFilter)
  const [limit, show] = useState(batch)
  const generation = useRef(0)
  const loading = useRef(false)
  const load = useCallback(async () => {
    const request = ++generation.current
    loading.current = true
    const [a, s] = await Promise.allSettled([listApprovals(), listSessions()])
    if (request !== generation.current) return
    loading.current = false
    if (a.status === 'fulfilled') setApprovals(a.value ?? [])
    if (s.status === 'fulfilled') setSessions(s.value.items ?? [])
    setMissingNames(s.status === 'rejected')
    setError(a.status === 'rejected' ? formatUserError(a.reason) : null)
    setLoaded(true)
  }, [])

  useEffect(() => {
    void load()
    const t = setInterval(() => { if (!document.hidden && !loading.current) void load() }, 5000)
    return () => clearInterval(t)
  }, [load])

  const inbox = useMemo(() => buildInbox(approvals, sessions, Date.now(), approvals.length), [approvals, sessions])
  const stats = useMemo(() => queueStats(inbox.pending, inbox.decided), [inbox])
  const list = tab === 'pending' ? inbox.pending : inbox.decided
  const matches = filterQueue(list, filters)
  const visible = matches.slice(0, limit)
  const agents = [...new Set([...inbox.pending, ...inbox.decided].flatMap(item => item.agent ? [item.agent] : []))].sort()
  const kinds = [...new Set(approvals.map(a => a.kind))].sort()
  function update(part: Partial<QueueFilter>) {
    setFilters(f => ({ ...f, ...part }))
    show(batch)
  }

  if (focus) {
    const item = [...inbox.pending, ...inbox.decided].find(i => i.approval.id === focus)
    return <div className="space-y-5 aq">
      <h1 className="sn-page-title">Approval request</h1>
      <div className="sn-appr-actions">
        <Link className="auth-link" to="/app/approvals">All approvals</Link>
        <Link className="auth-link" to="/app/approvals/workload">Approval workload</Link>
        <button className="zf-btn" onClick={() => void load()}>Refresh</button>
      </div>
      {error ? <Notice tone="error">Could not refresh request. {error}</Notice>
        : !loaded ? <p>Loading…</p>
        : !item ? <p>This request is no longer visible.</p>
        : item.approval.status === 'pending'
          ? <ul className="sn-appr-list"><ApprovalCard key={focus} item={item} refresh={load} /></ul>
          : <History items={[item]} />}
    </div>
  }

  return <div className="space-y-5 aq">
    <header>
      <h1 className="sn-page-title">Approvals</h1>
      <p className="sn-page-sub">Oldest requests first. Overdue means waiting at least one hour.</p>
      <Link className="auth-link" to="/app/approvals/workload">Approval workload ↗</Link>
    </header>
    {loaded && !error && <div className="sn-stats">
      {[
        ['Overdue', stats.overdue], ['Expired', stats.expired], ['Failed to apply', stats.failed],
        ['Median decision time (' + stats.samples + ')', stats.median === null ? '—' : formatDuration(stats.median)],
      ].map(([label, value]) => <div className="sn-stat" key={label}>
        <span className="sn-stat-label">{label}</span><span className="sn-stat-value">{value}</span>
      </div>)}
    </div>}
    <Segmented label="Show" value={tab} onChange={(next: Tab) => { setTab(next); update({ state: '' }) }}
      options={[
        { value: 'pending', label: 'Waiting (' + inbox.pending.length + ')' },
        { value: 'decided', label: 'Decided (' + inbox.decided.length + ')' },
      ]} />
    <div className="aq-fields">
      <label>Search requests<input className="sn-input" type="search" placeholder="Prompt, note, ID…" value={filters.query}
        onChange={e => update({ query: e.target.value })} /></label>
      <label>Agent<select className="sn-input" value={filters.agent} onChange={e => update({ agent: e.target.value })}>
        <option value="">All agents</option>
        {filters.agent && !agents.includes(filters.agent) && <option>{filters.agent}</option>}
        {agents.map(a => <option key={a}>{a}</option>)}
      </select></label>
      <label>Kind<select className="sn-input" value={filters.kind} onChange={e => update({ kind: e.target.value })}>
        <option value="">All kinds</option>
        {filters.kind && !kinds.includes(filters.kind) && <option>{filters.kind}</option>}
        {kinds.map(k => <option key={k}>{k}</option>)}
      </select></label>
      <label>Outcome<select className="sn-input" value={filters.state} onChange={e => update({ state: e.target.value })}>
        <option value="">All</option>
        {tab === 'pending' ? <option value="overdue">Overdue</option> : <>
          <option value="approved">Approved</option><option value="denied">Denied</option>
          <option value="expired">Expired</option><option value="apply-error">Failed to apply</option>
        </>}
      </select></label>
    </div>
    <div className="sn-appr-actions">
      <button className="zf-btn zf-btn-sm" onClick={() => update(emptyFilter)}>Reset filters</button>
      <button className="zf-btn zf-btn-sm" onClick={() => void load()}>Refresh</button>
      {loaded && <span aria-live="polite">Showing {visible.length} of {matches.length} matches</span>}
    </div>
    {error && <Notice tone="error">Could not refresh approvals. Displayed records may be stale. {error}</Notice>}
    {missingNames && <p>Session lookup failed. Agent names may be unavailable or stale.</p>}
    {!loaded ? <p>Loading…</p> : !matches.length ? !error && <p className="sn-empty">
      {list.length ? 'No matching requests.' : tab === 'pending' ? 'Nothing is waiting on you.' : 'No decisions yet.'}
    </p> : tab === 'pending' ? <ul className="sn-appr-list">
      {visible.map(item => <ApprovalCard key={item.approval.id} item={item} refresh={load} />)}
    </ul> : <History items={visible} />}
    {matches.length > limit && <button className="zf-btn" onClick={() => show(limit + batch)}>Show more</button>}
  </div>
}
