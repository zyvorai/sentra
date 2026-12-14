// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router'
import { listSessions } from '../api/agents'
import {
  capture,
  lifecycle,
  minute,
  queueKeys,
  queues,
  selectEntries,
  type Queue,
  type Snapshot,
  type Watch,
} from '../lib/sessionLifecycle'
import '../styles/agent-insights.css'

const stamp = (value: number) => new Date(value).toLocaleString()
function age(value: number) {
  const minutes = Math.floor(Math.abs(value) / minute)
  if (!minutes) return '<1m'
  if (minutes < 60) return minutes + 'm'
  if (minutes < 1440) return Math.floor(minutes / 60) + 'h ' + (minutes % 60) + 'm'
  return Math.floor(minutes / 1440) + 'd ' + Math.floor((minutes % 1440) / 60) + 'h'
}
function timing(row: Watch['entries'][number], now: number) {
  if (row.deadline !== null && ['overdue', 'soon', 'later'].includes(row.queue)) {
    const left = row.deadline - now
    return (
      <>
        {stamp(row.deadline)}
        <p>{left === 0 ? 'Due now' : left > 0 ? 'Due in ' + age(left) : age(left) + ' overdue'}</p>
      </>
    )
  }
  if (!Number.isFinite(row.updated) || row.updated > now) return 'Update time unavailable'
  return (
    <>
      Updated {age(now - row.updated)} ago<p>{stamp(row.updated)}</p>
    </>
  )
}

function download(summary: Watch['summary']) {
  const link = document.createElement('a')
  link.href = URL.createObjectURL(
    new Blob([JSON.stringify(summary, null, 2)], { type: 'application/json' }),
  )
  link.download = 'sentra-lifecycle.json'
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 1000)
}

function AgentTable({ watch, choose }: { watch: Watch; choose: (agent: string) => void }) {
  return (
    <details className="glass-panel insight-panel">
      <summary>Breakdown by agent ({watch.agents.length})</summary>
      <div className="insight-scroll" role="region" aria-label="Agents by lifecycle state" tabIndex={0}>
        <table>
          <thead>
            <tr>
              <th>Filter by agent</th>
              <th>Sessions</th>
              {queueKeys.map((key) => (
                <th key={key}>{queues[key]}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {watch.agents.map((group) => (
              <tr key={group.agent}>
                <td>
                  <button className="auth-link" onClick={() => choose(group.agent)}>
                    {group.agent}
                  </button>
                </td>
                <td>{group.total}</td>
                {queueKeys.map((key) => (
                  <td key={key}>{group.counts[key]}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  )
}

type Filter = Queue | 'attention' | 'all'
function SessionTable({ watch, at }: { watch: Watch; at: number }) {
  const [queue, setQueue] = useState<Filter>('attention')
  const [changed, setChanged] = useState(false)
  const [search, setSearch] = useState('')
  const [limit, setLimit] = useState(25)
  const rows = selectEntries(watch, queue, changed, search)
  const { counts } = watch.summary
  function pick(value: Filter) {
    setLimit(25)
    setQueue(value)
  }
  return (
    <section className="glass-panel insight-panel">
      <h2>Session queues</h2>
      <div className="insight-legend">
        {queueKeys.map((key) => (
          <button key={key} className="zf-btn" aria-pressed={queue === key} onClick={() => pick(key)}>
            {queues[key]} · {counts[key]}
          </button>
        ))}
      </div>
      <p>
        Needs attention includes past deadlines, upcoming deadlines, pending releases and unknown states.
        Missing release flags on finished sessions and inconsistent records appear under unknown state.
      </p>
      <div className="insight-fields">
        <label>
          Queue
          <select className="sn-input" value={queue} onChange={(e) => pick(e.target.value as Filter)}>
            <option value="attention">Needs attention</option>
            <option value="all">All sessions</option>
            {queueKeys.map((key) => (
              <option key={key} value={key}>
                {queues[key]}
              </option>
            ))}
          </select>
        </label>
        <label>
          Search sessions
          <input
            className="sn-input"
            type="search"
            value={search}
            placeholder="Agent, version, ID or status"
            onChange={(e) => {
              setSearch(e.target.value)
              setLimit(25)
            }}
          />
        </label>
      </div>
      <div className="insight-line">
        <label>
          <input
            type="checkbox"
            checked={changed}
            disabled={!watch.summary.changes}
            onChange={(e) => {
              setChanged(e.target.checked)
              setLimit(25)
            }}
          />{' '}
          Changes since last snapshot only
        </label>
        <button
          className="zf-btn"
          onClick={() => {
            setChanged(false)
            setSearch('')
            pick('all')
          }}
        >
          Show all sessions
        </button>
      </div>
      <p role="status">
        {rows.length} matching sessions ·{' '}
        {queue === 'attention' ? 'Needs attention' : queue === 'all' ? 'All sessions' : queues[queue]}
      </p>
      {rows.length > 0 && (
        <div className="insight-scroll" role="region" aria-label="Matching sessions" tabIndex={0}>
          <table>
            <thead>
              <tr>
                <th>Run</th>
                <th>Queue</th>
                <th>Deadline or update</th>
                <th>Status</th>
                <th>Changes</th>
              </tr>
            </thead>
            <tbody>
              {rows.slice(0, limit).map((row) => (
                <tr key={row.id}>
                  <td>
                    <Link className="auth-link" to={'/app/runs/' + encodeURIComponent(row.id)}>
                      {row.agent} · {row.version}
                    </Link>
                    <p>{row.id}</p>
                  </td>
                  <td>{queues[row.queue]}</td>
                  <td>{timing(row, at)}</td>
                  <td>{row.status}</td>
                  <td>{row.events.join(' · ') || '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {rows.length > limit && (
        <button className="zf-btn" onClick={() => setLimit(limit + 25)}>
          Show more sessions
        </button>
      )}
    </section>
  )
}

export default function SessionLifecycle() {
  const [snapshots, setSnapshots] = useState<{ current: Snapshot; previous?: Snapshot }>()
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState(false)
  const [automatic, setAutomatic] = useState(false)
  const [agent, setAgent] = useState('')
  const [horizon, setHorizon] = useState(30)
  const pending = useRef(false)
  const load = useCallback(async () => {
    if (pending.current) return
    pending.current = true
    setBusy(true)
    try {
      const result = await listSessions()
      if (!Array.isArray(result?.items)) throw new Error('Missing session list')
      const current = capture(result.items, Date.now())
      setSnapshots((old) => ({ current, previous: old?.current }))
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
  useEffect(() => {
    if (!automatic) return
    const tick = () => {
      if (!document.hidden) void load()
    }
    const timer = setInterval(tick, 30000)
    document.addEventListener('visibilitychange', tick)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', tick)
    }
  }, [automatic, load])
  const watch = useMemo(
    () => snapshots && lifecycle(snapshots.current, snapshots.previous, agent, horizon),
    [snapshots, agent, horizon],
  )
  const names = new Set([agent])
  if (snapshots) for (const row of snapshots.current.sessions.values()) names.add(row.agent)
  const changes = watch?.summary.changes
  return (
    <div className="insights space-y-5">
      <header className="insight-line">
        <div>
          <h1 className="sn-page-title">Session lifecycle</h1>
          <p className="sn-page-sub">Track expiry deadlines and sandbox release across visible runs.</p>
        </div>
        <Link className="auth-link" to="/app/runs">
          All runs
        </Link>
        <Link className="auth-link" to="/app/runs/power">Hibernate or resume</Link>
        <Link className="auth-link" to="/app/agent-insights/startup">
          Startup performance
        </Link>
        <button className="zf-btn" disabled={busy} onClick={load}>
          Refresh
        </button>
      </header>
      <section className="glass-panel insight-panel">
        <div className="insight-fields">
          <label>
            Agent
            <select className="sn-input" value={agent} onChange={(e) => setAgent(e.target.value)}>
              <option value="">All agents</option>
              {Array.from(names)
                .filter(Boolean)
                .sort()
                .map((name) => (
                  <option key={name}>{name}</option>
                ))}
            </select>
          </label>
          <label>
            Due soon within
            <select
              className="sn-input"
              value={horizon}
              onChange={(e) => setHorizon(Number(e.target.value))}
            >
              {[5, 15, 30, 60, 240, 1440].map((n) => (
                <option key={n} value={n}>
                  {n < 60 ? n + ' minutes' : n === 60 ? '1 hour' : n / 60 + ' hours'}
                </option>
              ))}
            </select>
          </label>
        </div>
        <div className="insight-line">
          <label>
            <input
              type="checkbox"
              checked={automatic}
              onChange={(e) => setAutomatic(e.target.checked)}
            />{' '}
            Refresh every 30s while visible
          </label>
          <button
            className="zf-btn"
            disabled={!watch || busy}
            onClick={() => watch && download(watch.summary)}
          >
            Export aggregate JSON
          </button>
        </div>
        {busy && <p role="status">Refreshing sessions…</p>}
        {error && (
          <p role="alert">
            Refresh failed.{' '}
            {watch ? 'Showing the last successful snapshot.' : 'Session data unavailable.'}
          </p>
        )}
        {watch && snapshots && (
          <>
            <h2>
              {watch.summary.total} sessions · {stamp(snapshots.current.at)}
            </h2>
            <p>
              Deadlines use the browser clock at refresh. A pending release means the runtime has yet to
              confirm cleanup. The last update time may differ from the end of the run.
            </p>
            {changes && snapshots.previous ? (
              <p>
                Since {stamp(snapshots.previous.at)} · {changes.appeared} newly visible ·{' '}
                {changes.finished} finished · {changes.confirmed} releases confirmed · {changes.missing}{' '}
                no longer visible
              </p>
            ) : (
              <p>Refresh to compare two snapshots.</p>
            )}
            <p>
              Export covers all queues for the selected agent scope. Search and change filters apply to
              the session list only.
            </p>
          </>
        )}
      </section>
      {watch && snapshots && (
        <>
          {!agent && watch.agents.length > 0 && <AgentTable watch={watch} choose={setAgent} />}
          <SessionTable key={agent} watch={watch} at={snapshots.current.at} />
        </>
      )}
    </div>
  )
}
