// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router'
import { listSessions, type SessionView, type StartPolicy } from '../api/agents'
import { useAuth } from '../contexts/AuthContext'
import { parseTarget, startupReport, startupSummary, type StartupReport } from '../lib/agentStartup'
import '../styles/agent-insights.css'

const ms = (value: number | null) => (value === null ? '—' : value.toLocaleString() + ' ms')
const pct = (value: number | null) => (value === null ? '—' : (value * 100).toFixed(1) + '%')
const date = (time: number) =>
  new Date(time).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
const options = (values: string[]) =>
  Array.from(new Set(values.filter(Boolean)))
    .sort()
    .map((v) => <option key={v}>{v}</option>)

function save(report: StartupReport) {
  const a = document.createElement('a')
  a.href = URL.createObjectURL(
    new Blob([JSON.stringify(startupSummary(report), null, 2)], { type: 'application/json' }),
  )
  a.download = 'sentra-startup.json'
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 1000)
}

function Latency({ report }: { report: StartupReport }) {
  const { current, previous, trend } = report
  const max = Math.max(1, ...trend.map((t) => t.p95 ?? 0))
  return (
    <section className="glass-panel insight-panel">
      <h2>Startup latency</h2>
      <div className="insight-scroll" tabIndex={0} role="region" aria-label="Startup latency">
        <table>
          <thead>
            <tr>
              {[
                'Mode',
                'Timed / total',
                'p50',
                'p95',
                'Over target',
                'Previous p95',
                'Previous timed',
                'p95 change',
              ].map((h) => (
                <th key={h}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {(['all', 'warm', 'cold'] as const).map((mode) => {
              const stats = current[mode],
                prior = previous[mode]
              const delta = stats.p95 === null || prior.p95 === null ? null : stats.p95 - prior.p95
              return (
                <tr key={mode}>
                  <th>{mode}</th>
                  <td>
                    {stats.samples} / {stats.sessions}
                  </td>
                  <td>{ms(stats.p50)}</td>
                  <td>{ms(stats.p95)}</td>
                  <td>{stats.over}</td>
                  <td>{ms(prior.p95)}</td>
                  <td>{prior.samples}</td>
                  <td>
                    {delta !== null && delta > 0 ? '+' : ''}
                    {ms(delta)}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
      <p>
        Nearest-rank percentiles use reported startup times only. Small samples can swing sharply. The
        previous window covers the preceding {report.days === 1 ? '24 hours' : report.days + ' days'}.
      </p>
      <details>
        <summary>{report.days === 1 ? 'Hourly' : 'Daily'} startup trend</summary>
        <div className="insight-scroll" tabIndex={0} role="region" aria-label="Startup trend">
          <table>
            <thead>
              <tr>
                <th>Interval start</th>
                <th>Timed / total</th>
                <th>p50</th>
                <th>p95</th>
                <th>Over target</th>
              </tr>
            </thead>
            <tbody>
              {trend.map((t) => (
                <tr key={t.from}>
                  <td>{date(t.from)}</td>
                  <td>
                    {t.samples} / {t.sessions}
                  </td>
                  <td>{ms(t.p50)}</td>
                  <td>
                    {t.p95 !== null && <meter aria-label="p95 milliseconds" max={max} value={t.p95} />}{' '}
                    {ms(t.p95)}
                  </td>
                  <td>{t.over}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </section>
  )
}

function SlowRuns({ report }: { report: StartupReport }) {
  const [limit, setLimit] = useState(20)
  const { slow, target } = report
  return (
    <section className="glass-panel insight-panel">
      <h2>
        Starts above {ms(target)} · {slow.length}
      </h2>
      {!report.current.all.samples ? (
        <p>No startup timings available.</p>
      ) : !slow.length ? (
        <p>All timed starts met the target.</p>
      ) : (
        <>
          <div className="insight-scroll" tabIndex={0} role="region" aria-label="Slow runs">
            <table>
              <thead>
                <tr>
                  <th>Run</th>
                  <th>Startup</th>
                  <th>Policy</th>
                  <th>Mode</th>
                  <th>Created</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {slow.slice(0, limit).map((r) => (
                  <tr key={r.id}>
                    <td>
                      <Link className="auth-link" to={'/app/runs/' + encodeURIComponent(r.id)}>
                        {r.agent} · {r.agent_version} · {r.id}
                      </Link>
                    </td>
                    <td>{ms(r.startup_ms)}</td>
                    <td>{r.start_policy ?? '—'}</td>
                    <td>{r.start_mode ?? '—'}</td>
                    <td>{date(Date.parse(r.created_at))}</td>
                    <td>{r.status}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {slow.length > limit && (
            <button className="zf-btn" onClick={() => setLimit(limit + 20)}>
              Show more runs
            </button>
          )}
        </>
      )}
    </section>
  )
}

export default function AgentStartup() {
  const { user } = useAuth()
  const [snapshot, setSnapshot] = useState<{ rows: SessionView[]; now: number }>()
  const [revision, refresh] = useState(0)
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState(false)
  const [agent, setAgent] = useState('')
  const [version, setVersion] = useState('')
  const [policy, setPolicy] = useState<StartPolicy | ''>('')
  const [days, setDays] = useState(7)
  const [raw, setRaw] = useState('1000')
  const target = parseTarget(raw)
  useEffect(() => {
    let active = true
    listSessions()
      .then((result) => {
        if (!active) return
        if (!Array.isArray(result?.items)) throw new Error('Missing sessions')
        setSnapshot({ rows: result.items, now: Date.now() })
      })
      .catch(() => {
        if (active) setError(true)
      })
      .finally(() => {
        if (active) setBusy(false)
      })
    return () => {
      active = false
    }
  }, [revision])
  const report = useMemo(
    () =>
      snapshot && target !== null
        ? startupReport(snapshot.rows, { agent, version, days, policy, target }, snapshot.now)
        : null,
    [snapshot, agent, version, days, policy, target],
  )
  const rows = snapshot?.rows ?? []
  const stats = report?.current
  function focus(name: string, v = '') {
    setAgent(name)
    setVersion(v)
  }
  return (
    <div className="insights space-y-5">
      <header className="insight-line">
        <div>
          <h1 className="sn-page-title">Startup performance</h1>
          <p className="sn-page-sub">Compare sandbox startup times across agents and versions.</p>
        </div>
        <Link className="auth-link" to="/app/agent-insights">
          Agent insights
        </Link>
        {user?.role === 'admin' && (
          <Link className="auth-link" to="/app/agents/pools">
            Warm pools
          </Link>
        )}
        <button
          className="zf-btn"
          disabled={busy}
          onClick={() => {
            setBusy(true)
            setError(false)
            refresh(revision + 1)
          }}
        >
          Refresh
        </button>
      </header>
      <section className="glass-panel insight-panel">
        <div className="insight-fields">
          <label>
            Agent
            <select className="sn-input" value={agent} onChange={(e) => focus(e.target.value)}>
              <option value="">All agents</option>
              {options([agent, ...rows.map((r) => r.agent)])}
            </select>
          </label>
          <label>
            Version
            <select
              className="sn-input"
              disabled={!agent}
              value={version}
              onChange={(e) => setVersion(e.target.value)}
            >
              <option value="">All versions</option>
              {options([version, ...rows.filter((r) => r.agent === agent).map((r) => r.agent_version)])}
            </select>
          </label>
          <label>
            Start policy
            <select
              className="sn-input"
              value={policy}
              onChange={(e) => setPolicy(e.target.value as StartPolicy | '')}
            >
              <option value="">All policies</option>
              {options(['prefer-warm', 'cold-only', 'require-warm'])}
            </select>
          </label>
          <label>
            Window
            <select className="sn-input" value={days} onChange={(e) => setDays(Number(e.target.value))}>
              <option value="1">Last 24 hours</option>
              <option value="7">Last 7 days</option>
              <option value="30">Last 30 days</option>
            </select>
          </label>
          <label>
            Target (ms)
            <input
              className="sn-input"
              inputMode="numeric"
              aria-invalid={target === null}
              value={raw}
              onChange={(e) => setRaw(e.target.value)}
            />
          </label>
        </div>
        <div className="insight-line">
          <button
            className="zf-btn"
            onClick={() => {
              focus('')
              setPolicy('')
              setDays(7)
              setRaw('1000')
            }}
          >
            Reset filters
          </button>
          <button className="zf-btn" disabled={!report || busy} onClick={() => report && save(report)}>
            Export aggregate JSON
          </button>
        </div>
        {target === null && <p role="alert">Enter a positive whole number of milliseconds.</p>}
        {busy && <p role="status">Loading sessions…</p>}
        {error && (
          <p role="alert">
            Refresh failed. {snapshot ? 'Showing the previous snapshot.' : 'Session data unavailable.'}
          </p>
        )}
        {report && (
          <p>
            Visible sessions by creation time · As of {date(report.now)} · {report.invalidDates} invalid
            or future dates excluded. Requests rejected before session creation are absent.
          </p>
        )}
      </section>
      {report && stats && (
        <>
          {!stats.all.sessions && <p role="status">No sessions in this window match the filters.</p>}
          <Latency report={report} />
          <section className="glass-panel insight-panel">
            <h2>Warm hit rate · {pct(stats.hitRate)}</h2>
            <p>
              {stats.hits} warm hits · {stats.fallback} cold fallbacks · {stats.forced} forced cold
              starts · {stats.unknownMode} unknown modes
            </p>
            <p>
              Hit rate counts prefer-warm sessions with a known mode, including those without timings.
              Cold fallback can also mean the agent has no pool configured.
            </p>
            {report.releases.length > 0 && (
              <>
                <div
                  className="insight-scroll"
                  tabIndex={0}
                  role="region"
                  aria-label="Startup by version"
                >
                  <table>
                    <thead>
                      <tr>
                        <th>Filter by release</th>
                        <th>Timed / total</th>
                        <th>Over target</th>
                        <th>Warm p95</th>
                        <th>Cold p95</th>
                        <th>Hit rate</th>
                        <th>Fallbacks</th>
                        <th>Compare</th>
                      </tr>
                    </thead>
                    <tbody>
                      {report.releases.map((r) => (
                        <tr key={JSON.stringify([r.agent, r.version])}>
                          <td>
                            <button className="auth-link" onClick={() => focus(r.agent, r.version)}>
                              {r.agent} · {r.version}
                            </button>
                          </td>
                          <td>
                            {r.stats.all.samples} / {r.stats.all.sessions}
                          </td>
                          <td>{r.stats.all.over}</td>
                          <td>{ms(r.stats.warm.p95)}</td>
                          <td>{ms(r.stats.cold.p95)}</td>
                          <td>{pct(r.stats.hitRate)}</td>
                          <td>{r.stats.fallback}</td>
                          <td>
                            {r.pair ? (
                              <Link className="auth-link" to={'/app/runs/compare?' + r.pair}>
                                Compare runs
                              </Link>
                            ) : (
                              '—'
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <p>
                  Compare the fastest warm hit with the slowest cold fallback for each version. These
                  examples may have different workloads.
                </p>
              </>
            )}
          </section>
          <SlowRuns report={report} />
        </>
      )}
    </div>
  )
}
