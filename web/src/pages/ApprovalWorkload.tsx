// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router'
import { listApprovals, listSessions } from '../api/agents'
import {
  priorities,
  priorityKeys,
  snapshot,
  workload,
  type Snapshot,
  type Scope,
  type Workload,
} from '../lib/approvalWorkload'
import { formatDuration } from '../lib/runTrace'
import '../styles/agent-insights.css'

const duration = (ms: number | null) => (ms === null ? '—' : formatDuration(ms))
const stamp = (ms: number) => new Date(ms).toLocaleString()
const requestLink = (id: string) => '/app/approvals?' + new URLSearchParams({ request: id })
const defaults: Scope = { days: 7, horizonMinutes: 15, targetMinutes: 60, agent: '', kind: '' }

function save(summary: Workload['summary']) {
  const a = document.createElement('a')
  a.href = URL.createObjectURL(
    new Blob([JSON.stringify(summary, null, 2)], { type: 'application/json' }),
  )
  a.download = 'sentra-approval-workload.json'
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 1000)
}

function Flow({ report }: { report: Workload }) {
  const { current, previous, trend, days, undated, targetMinutes } = report.summary
  return (
    <section className="glass-panel insight-panel">
      <h2>Requests and decisions</h2>
      <div className="insight-scroll" role="region" aria-label="Throughput" tabIndex={0}>
        <table>
          <thead>
            <tr>
              {[
                'Window',
                'Received',
                'Approved',
                'Denied',
                'Expired',
                'Apply errors',
                'p50',
                'p95',
                'Under target / timed',
              ].map((h) => (
                <th key={h}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {[current, previous].map((m, i) => (
              <tr key={i}>
                <th>{i ? 'Previous' : 'Current'}</th>
                <td>{m.arrivals}</td>
                <td>{m.approved}</td>
                <td>{m.denied}</td>
                <td>{m.expired}</td>
                <td>{m.failed}</td>
                <td>{duration(m.p50)}</td>
                <td>{duration(m.p95)}</td>
                <td>
                  {m.within} / {m.samples}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p>
        Received counts use creation time. Outcomes use decision time, so they can include older
        requests. Apply errors can overlap outcomes. {undated} records with missing, invalid or future
        decision times excluded from outcomes.
      </p>
      <p>
        Nearest-rank decision times include approvals and denials with valid durations. The local target
        is under {targetMinutes} minutes.
      </p>
      <details>
        <summary>{days === 1 ? 'Hourly' : 'Daily'} activity</summary>
        <div className="insight-scroll" role="region" aria-label="Activity" tabIndex={0}>
          <table>
            <thead>
              <tr>
                <th>Interval start</th>
                <th>Received</th>
                <th>Approved</th>
                <th>Denied</th>
                <th>Expired</th>
                <th>Apply errors</th>
              </tr>
            </thead>
            <tbody>
              {trend.map((t) => (
                <tr key={t.from}>
                  <td>{stamp(t.from)}</td>
                  <td>{t.arrivals}</td>
                  <td>{t.approved}</td>
                  <td>{t.denied}</td>
                  <td>{t.expired}</td>
                  <td>{t.failed}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
      {report.failures.length > 0 && (
        <details>
          <summary>Review apply errors ({report.failures.length})</summary>
          <div className="insight-scroll">
            {report.failures.map((r) => (
              <p key={r.id}>
                <Link className="auth-link" to={requestLink(r.id)}>
                  {r.agent ?? 'Unmatched'} · {r.kind} · {stamp(r.decided)} · {r.id}
                </Link>
              </p>
            ))}
          </div>
        </details>
      )}
    </section>
  )
}

function Backlog({ report, choose }: { report: Workload; choose: (kind: string) => void }) {
  const { counts, waiting, late } = report.summary
  const [selected, select] = useState<keyof typeof priorities | ''>('')
  const [limit, show] = useState(25)
  const rows = report.pending.filter((row) => !selected || row.priority === selected)
  return (
    <section className="glass-panel insight-panel">
      <h2>
        {waiting} pending · {late} at or over target
      </h2>
      <p>
        All pending requests are included regardless of age. Each appears once, with ended runs first,
        then deadlines, then waiting time. The total over target includes all groups.
      </p>
      <div className="insight-legend">
        {priorityKeys.map((key) => (
          <button
            key={key}
            className="zf-btn"
            aria-pressed={selected === key}
            onClick={() => {
              select(selected === key ? '' : key)
              show(25)
            }}
          >
            {priorities[key]} · {counts[key]}
          </button>
        ))}
      </div>
      {report.groups.length > 0 && (
        <details>
          <summary>Pending by request kind</summary>
          <div className="insight-scroll" role="region" aria-label="Request kinds" tabIndex={0}>
            <table>
              <thead>
                <tr>
                  <th>Filter by kind</th>
                  <th>Pending</th>
                  <th>Past or due soon (excluding known ended runs)</th>
                  <th>At or over target</th>
                  <th>Oldest wait</th>
                </tr>
              </thead>
              <tbody>
                {report.groups.map((g) => (
                  <tr key={g.kind}>
                    <td>
                      <button className="auth-link" onClick={() => choose(g.kind)}>
                        {g.kind}
                      </button>
                    </td>
                    <td>{g.total}</td>
                    <td>{g.urgent}</td>
                    <td>{g.late}</td>
                    <td>{duration(g.oldest)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}
      <div className="insight-line">
        <p role="status">
          {selected ? priorities[selected] : 'All pending'} · {rows.length} requests
        </p>
        {selected && (
          <button className="zf-btn" onClick={() => select('')}>
            Show all pending
          </button>
        )}
      </div>
      {rows.length > 0 && (
        <div className="insight-scroll" role="region" aria-label="Pending approvals" tabIndex={0}>
          <table>
            <thead>
              <tr>
                <th>Request</th>
                <th>Run</th>
                <th>Priority</th>
                <th>Wait</th>
                <th>Earliest known deadline</th>
              </tr>
            </thead>
            <tbody>
              {rows.slice(0, limit).map((r) => (
                <tr key={r.id}>
                  <td>
                    <Link className="auth-link" to={requestLink(r.id)}>
                      {r.kind} · {r.id}
                    </Link>
                  </td>
                  <td>
                    <Link className="auth-link" to={'/app/runs/' + encodeURIComponent(r.session)}>
                      {r.agent ?? 'Unmatched'} · {r.session}
                    </Link>
                  </td>
                  <td>{priorities[r.priority]}</td>
                  <td>{duration(r.age)}</td>
                  <td>{r.deadline ? r.deadline.source + ' · ' + stamp(r.deadline.at) : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {rows.length > limit && (
        <button className="zf-btn" onClick={() => show(limit + 25)}>
          Show more requests
        </button>
      )}
      <p>
        Deadlines use the earliest reported session or changeset expiry. Missing data can hide deadlines.
        Open a request to check its current state before deciding.
      </p>
    </section>
  )
}

export default function ApprovalWorkload() {
  const [data, setData] = useState<Snapshot>()
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState(false)
  const [scope, setScope] = useState(defaults)
  const [reset, setReset] = useState(0)
  const pending = useRef(false)
  const load = useCallback(async () => {
    if (pending.current) return
    pending.current = true
    setBusy(true)
    try {
      const [requests, sessions] = await Promise.allSettled([listApprovals(), listSessions()])
      if (requests.status === 'rejected' || !Array.isArray(requests.value))
        throw new Error('Missing approvals')
      const runs =
        sessions.status === 'fulfilled' && Array.isArray(sessions.value?.items)
          ? sessions.value.items
          : null
      setData(snapshot(requests.value, runs, Date.now()))
      if (!runs) setScope((old) => ({ ...old, agent: '' }))
      setError(false)
    } catch {
      setError(true)
    } finally {
      pending.current = false
      setBusy(false)
    }
  }, [])
  useEffect(() => {
    void load()
  }, [load])
  const report = useMemo(() => data && workload(data, scope), [data, scope])
  const agents = [...new Set([scope.agent, ...(data?.rows.map((r) => r.agent) ?? [])])]
    .filter((v): v is string => !!v)
    .sort()
  const kinds = [...new Set([scope.kind, ...(data?.rows.map((r) => r.kind) ?? [])])]
    .filter(Boolean)
    .sort()
  const choose = (kind: string) => setScope({ ...scope, kind })
  return (
    <div className="insights space-y-5">
      <header className="insight-line">
        <div>
          <h1 className="sn-page-title">Approval workload</h1>
          <p className="sn-page-sub">Find time-sensitive requests and compare decision times.</p>
        </div>
        <Link className="auth-link" to="/app/approvals">
          Approvals
        </Link>
        <button className="zf-btn" disabled={busy} onClick={load}>
          Refresh
        </button>
      </header>
      <section className="glass-panel insight-panel">
        <div className="insight-fields">
          <label>
            Agent
            <select
              className="sn-input"
              disabled={data?.partial}
              value={JSON.stringify(scope.agent)}
              onChange={(e) => setScope({ ...scope, agent: JSON.parse(e.target.value) })}
            >
              <option value='""'>All agents</option>
              <option value="null">Unmatched sessions</option>
              {agents.map((a) => (
                <option key={a} value={JSON.stringify(a)}>
                  {a}
                </option>
              ))}
            </select>
          </label>
          <label>
            Kind
            <select className="sn-input" value={scope.kind} onChange={(e) => choose(e.target.value)}>
              <option value="">All kinds</option>
              {kinds.map((k) => (
                <option key={k}>{k}</option>
              ))}
            </select>
          </label>
          <label>
            Activity window
            <select
              className="sn-input"
              value={scope.days}
              onChange={(e) => setScope({ ...scope, days: Number(e.target.value) })}
            >
              <option value="1">Last 24 hours</option>
              <option value="7">Last 7 days</option>
              <option value="30">Last 30 days</option>
            </select>
          </label>
          {(['targetMinutes', 'horizonMinutes'] as const).map((key) => (
            <label key={key}>
              {key === 'targetMinutes' ? 'Wait target' : 'Due soon within'}
              <select
                className="sn-input"
                value={scope[key]}
                onChange={(e) => setScope({ ...scope, [key]: Number(e.target.value) })}
              >
                {[5, 15, 30, 60, 120, 240].map((m) => (
                  <option key={m} value={m}>
                    {m} minutes
                  </option>
                ))}
              </select>
            </label>
          ))}
        </div>
        <div className="insight-line">
          <button
            className="zf-btn"
            onClick={() => {
              setScope(defaults)
              setReset(reset + 1)
            }}
          >
            Reset filters
          </button>
          <button
            className="zf-btn"
            disabled={!report || busy}
            onClick={() => report && save(report.summary)}
          >
            Export aggregate JSON
          </button>
        </div>
        {busy && <p role="status">Loading requests…</p>}
        {error && (
          <p role="alert">
            Approval refresh failed. {data ? 'Showing the previous snapshot.' : 'No data available.'}
          </p>
        )}
        {data?.partial && (
          <p role="alert">
            Sessions unavailable. Showing all agents without session deadlines or run states.
          </p>
        )}
        {data && report && (
          <p>
            Visible requests at {stamp(data.now)} · {report.summary.unmatched} without a matching agent.
            Export covers the selected agent and kind across all priorities. Settings only affect this
            report.
          </p>
        )}
      </section>
      {report && (
        <>
          <Backlog key={JSON.stringify([scope, reset])} report={report} choose={choose} />
          <Flow report={report} />
        </>
      )}
    </div>
  )
}
