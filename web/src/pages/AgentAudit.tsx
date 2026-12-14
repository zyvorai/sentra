// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { useEffect, useMemo, useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import { listAudit, listSessions, type AuditPage, type AuditRow } from '../api/agents'
import { useAuth } from '../contexts/AuthContext'
import { phaseCounts } from '../lib/governance'
import {
  auditLink, auditScope, auditSlice, chainMessage, initialFilters, linkStatus, nearby, scopedRows,
  selectAudit, summary, windowSize, type AuditFilters,
} from '../lib/auditInvestigation'
import { formatUserError } from '../utils/apiError'
import { Notice, Pill, toneOfStatus } from '../components/ui'
import '../styles/auditInvestigation.css'

type Run = { id: string; agent: string }
type Snapshot = { rows: AuditRow[]; chain: AuditPage['chain']; fetchedAt: number }

function Entry({ row, rows, global }: { row: AuditRow; rows: AuditRow[]; global: boolean }) {
  const context = nearby(rows, row)
  return <div className="ai-entry">
    <strong>#{row.seq} · {row.action}</strong>
    <p>{row.at}</p>
    {row.subject && <p>{row.subject}</p>}
    {row.session_id && <div className="ai-line">
      <Link className="auth-link" to={'/app/runs/' + encodeURIComponent(row.session_id)}>Open run</Link>
      {global && <Link className="auth-link" to={auditLink(row.session_id)}>Inspect this run only</Link>}
      <code>{row.session_id}</code>
    </div>}
    {context.length > 1 && <>
      <strong>Nearby events in this run</strong>
      <p>From the loaded window, including events outside your filters.</p>
      <ol>{context.map(r => <li key={r.seq} aria-current={r.seq === row.seq ? 'true' : undefined}>
        #{r.seq} · {r.action} · {r.phase}
      </li>)}</ol>
    </>}
    <details>
      <summary>Hash references</summary>
      <p>Entry hash</p><code>{row.hash || 'Unavailable'}</code>
      <p>Previous hash</p><code>{row.prev_hash || 'Unavailable'}</code>
      <p>{linkStatus(row, rows.find(r => r.seq === row.seq - 1))}</p>
      <p>This compares stored references only. The runtime verifies the global chain.</p>
    </details>
  </div>
}

function Journal({ scope }: { scope: string }) {
  const [snapshot, setSnapshot] = useState<Snapshot>()
  const [error, setError] = useState('')
  const [paused, pause] = useState(false)
  const [revision, refresh] = useState(0)
  const [filters, setFilters] = useState(initialFilters)
  const [page, go] = useState(1)
  const [selected, inspect] = useState<number | null>(null)

  useEffect(() => {
    let active = true
    let timer: ReturnType<typeof setTimeout>
    async function load() {
      try {
        const data = await listAudit(windowSize, scope === 'all' ? undefined : scope)
        if (!active) return
        const rows = scopedRows(data.items, scope)
        setSnapshot({ rows, chain: data.chain, fetchedAt: Date.now() })
        setError('')
      } catch (e) {
        if (active) setError(formatUserError(e))
      } finally {
        if (active) timer = setTimeout(() => {
          if (document.hidden) {
            // Wait for visibility before reading another snapshot.
            document.addEventListener('visibilitychange', resume)
          } else void load()
        }, 10000)
      }
    }
    function resume() {
      if (document.hidden || !active) return
      document.removeEventListener('visibilitychange', resume)
      void load()
    }
    if (!paused) void load()
    return () => {
      active = false
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', resume)
    }
  }, [scope, paused, revision])

  function update(change: Partial<AuditFilters>) {
    setFilters(current => ({ ...current, ...change }))
    go(1)
    inspect(null)
  }
  function move(n: number) {
    pause(true)
    inspect(null)
    go(n)
  }
  const matches = useMemo(() => snapshot ? selectAudit(snapshot.rows, filters, snapshot.fetchedAt) : [], [snapshot, filters])
  const stats = useMemo(() => summary(matches), [matches])
  const { current, pages, items } = auditSlice(matches, page)
  const phases = phaseCounts(snapshot?.rows ?? [])
  const actions = useMemo(() => summary(snapshot?.rows ?? []).actions, [snapshot])
  const row = snapshot?.rows.find(r => r.seq === selected)
  return <>
    <div className="ai-line">
      <button className="zf-btn zf-btn-sm" disabled={!snapshot} onClick={() => {
        pause(!paused)
        inspect(null)
        go(1)
      }}>{paused ? 'Resume live updates' : 'Pause live updates'}</button>
      {!paused && <button className="zf-btn zf-btn-sm" onClick={() => refresh(n => n + 1)}>Refresh now</button>}
      {snapshot && <span>{paused ? 'Paused' : 'Live'} · fetched {new Date(snapshot.fetchedAt).toLocaleString()}</span>}
    </div>
    {error && <Notice tone="error">Could not refresh the journal. {error} {snapshot && 'Showing the last successful snapshot.'}</Notice>}
    {!snapshot ? !error && <p>Loading journal…</p> : <>
      <div className={'sn-chain ' + (snapshot.chain?.chain_ok ? 'sn-chain-ok' : 'sn-chain-bad')}
        role={snapshot.chain?.chain_ok ? 'status' : 'alert'}>{chainMessage(snapshot.chain)}</div>
      <p>Loaded {snapshot.rows.length} recent entries for this scope. The runtime returns up to {windowSize}.
        {snapshot.rows.length >= windowSize && ' Older entries may exist.'} Time filters use the snapshot time.</p>
      <div className="ai-fields">
        <label>Search the audit trail<input className="sn-input" type="search" placeholder="Action, subject, run…"
          value={filters.query} onChange={e => update({ query: e.target.value })} /></label>
        <label>Phase<select className="sn-input" value={filters.phase} onChange={e => update({ phase: e.target.value })}>
          <option value="">All phases</option>
          {[...new Set([...Object.keys(phases), filters.phase])].filter(Boolean).sort().map(p =>
            <option key={p} value={p}>{p} ({phases[p] ?? 0})</option>)}
        </select></label>
        <label>Action<select className="sn-input" value={filters.action} onChange={e => update({ action: e.target.value })}>
          <option value="">All actions</option>
          {filters.action && !actions.some(([a]) => a === filters.action) && <option>{filters.action}</option>}
          {actions.map(([a,n]) => <option key={a} value={a}>{a} ({n})</option>)}
        </select></label>
        <label>Time range<select className="sn-input" value={filters.minutes} onChange={e => update({ minutes: Number(e.target.value) })}>
          <option value="0">Loaded window</option><option value="15">Last 15 minutes</option>
          <option value="60">Last hour</option><option value="1440">Last 24 hours</option>
        </select></label>
      </div>
      <div className="ai-line">
        <label><input type="checkbox" checked={filters.oldest} onChange={e => update({ oldest: e.target.checked })} /> Oldest first</label>
        <button className="zf-btn zf-btn-sm" onClick={() => update(initialFilters)}>Reset filters</button>
      </div>
      <div className="sn-stats">
        {Object.entries({ Matches: matches.length, Runs: stats.sessions, Failed: stats.failed, Denied: stats.denied }).map(([name,n]) =>
          <div className="sn-stat" key={name}><span className="sn-stat-label">{name}</span><span className="sn-stat-value">{n}</span></div>)}
      </div>
      <div className="ai-line">
        <button className="zf-btn zf-btn-sm" disabled={current === 1} onClick={() => move(current - 1)}>Previous</button>
        <span aria-live="polite">Page {current} of {pages}</span>
        <button className="zf-btn zf-btn-sm" disabled={current === pages} onClick={() => move(current + 1)}>Next</button>
        <span>Changing pages or inspecting an entry pauses updates.</span>
      </div>
      {row && <section className="glass-panel ai-review">
        <button className="zf-btn zf-btn-sm" onClick={() => inspect(null)}>Close inspection</button>
        <Entry row={row} rows={snapshot.rows} global={scope === 'all'} />
      </section>}
      {!items.length ? <p className="sn-empty">No matching entries in this window.</p> :
        <div className="glass-panel sn-table-wrap" role="region" tabIndex={0} aria-label="Audit entries">
          <table className="sn-table">
            <thead><tr><th>Entry</th><th>Time</th><th>Action</th><th>Phase</th><th>Run</th></tr></thead>
            <tbody>{items.map(r => <tr key={r.seq}>
              <td><button className="auth-link" aria-label={'Inspect entry ' + r.seq} onClick={() => {
                pause(true)
                inspect(r.seq)
                requestAnimationFrame(() => document.querySelector<HTMLButtonElement>('.ai-review button')?.focus())
              }}>#{r.seq}</button></td>
              <td title={r.at}>{new Date(r.at).toLocaleString()}</td>
              <td>{r.action}{r.subject && <span className="sn-table-sub">{r.subject}</span>}</td>
              <td><Pill tone={toneOfStatus(r.phase)}>{r.phase}</Pill></td>
              <td>{r.session_id ? <Link to={'/app/runs/' + encodeURIComponent(r.session_id)} className="auth-link">{r.session_id.slice(0,8)}</Link> : '–'}</td>
            </tr>)}</tbody>
          </table>
        </div>}
    </>}
  </>
}

function AuditBrowser({ admin }: { admin: boolean }) {
  const [params, setParams] = useSearchParams()
  const session = params.get('session_id')
  const scope = auditScope(admin, session)
  const [runs, setRuns] = useState<Run[]>([])
  const [error, fail] = useState('')
  useEffect(() => {
    let active = true
    listSessions().then(r => {
      if (active) setRuns(r.items.map(({ id, agent }) => ({ id, agent })))
    }).catch(e => { if (active) fail(formatUserError(e)) })
    return () => { active = false }
  }, [])
  return <div className="space-y-5 ai-journal">
    <header>
      <h1 className="sn-page-title">Agent audit trail</h1>
      <Link className="auth-link" to="/app/runs/recordings">Verify recordings</Link>
      <p className="sn-page-sub">Review recent actions and decisions. Select an entry number to inspect its context.</p>
    </header>
    <label>Run scope
      <select className="sn-input" value={scope ?? ''} onChange={e => setParams(e.target.value === 'all' ? {} : { session_id: e.target.value })}>
        <option value="" disabled>Choose a run</option>
        {admin && <option value="all">All runs and journal events</option>}
        {scope && scope !== 'all' && !runs.some(r => r.id === scope) && <option value={scope}>{scope}</option>}
        {runs.map(r => <option key={r.id} value={r.id}>{r.agent} · {r.id}</option>)}
      </select>
    </label>
    {error && <Notice tone="error">Run list unavailable. {error}</Notice>}
    {scope ? <Journal key={scope} scope={scope} /> : <p>{session !== null ? 'Invalid run identifier.' : 'Select a run you own to load its audit entries.'}</p>}
  </div>
}

export default function AgentAudit() {
  const { user } = useAuth()
  return user ? <AuditBrowser key={JSON.stringify([user.id,user.tenant,user.role])} admin={user.role === 'admin'} /> : null
}
