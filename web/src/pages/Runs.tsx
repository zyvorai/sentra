// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { useEffect, useMemo, useState } from 'react'
import { useAuth } from '../contexts/AuthContext'
import { Link, useNavigate, useSearchParams } from 'react-router'
import SwarmMonitor from './SwarmMonitor'
import RunHandoffs from './RunHandoffs'
import { usePermissions } from '../hooks/usePermissions'
import { finished } from '../lib/operationsLab'
import RunIncidents from './RunIncidents'
import RunFamilies from './RunFamilies'
import { Search } from 'lucide-react'
import { listSessions, type SessionView } from '../api/agents'
import { ago, agentHistories } from '../lib/agentOverview'
import { filterRuns, formatDuration, runDurationMs, type RunStatusFilter } from '../lib/runTrace'
import { formatUserError } from '../utils/apiError'
import { Notice, Pill, Segmented, type PillTone } from '../components/ui'
import { displayStatus } from '../lib/runStatus'
import { OutcomeDots } from '../components/OutcomeDots'

const STATUSES: { value: RunStatusFilter; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'active', label: 'Running' },
  { value: 'completed', label: 'Completed' },
  { value: 'failed', label: 'Failed' },
  { value: 'cancelled', label: 'Cancelled' },
]

function tone(status: string): PillTone {
  if (status === 'completed') return 'ok'
  if (status === 'failed' || status === 'expired') return 'bad'
  if (status === 'cancelled') return 'idle'
  return 'live'
}

export default function Runs() {
  const { user } = useAuth()
  const navigate = useNavigate()
  const [params, setParams] = useSearchParams()
  const { canWrite } = usePermissions()
  const swarm = params.get('view') === 'swarms'
  const handoff = params.get('view') === 'handoffs'
  const review = params.get('view') === 'incidents'
  const family = params.get('family')
  const [now, tick] = useState(Date.now)
  const [picked, setPicked] = useState<string[]>([])
  const [sessions, setSessions] = useState<SessionView[]>([])
  const [error, setError] = useState<string | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [status, setStatus] = useState<RunStatusFilter>('all')
  const [agent, setAgent] = useState('')
  const [query, setQuery] = useState('')

  useEffect(() => {
    let active = true
    let timer: ReturnType<typeof setTimeout>
    async function load() {
      try {
        const res = await listSessions()
        if (!active) return
        const items = res.items ?? []
        setSessions(items)
        setPicked(ids => ids.filter(id => items.some(item => item.id === id)))
        tick(Date.now())
        setError(null)
      } catch (e) {
        if (active) setError(formatUserError(e))
      } finally {
        if (active) {
          setLoaded(true)
          timer = setTimeout(load, 5000)
        }
      }
    }
    void load()
    return () => { active = false; clearTimeout(timer) }
  }, [])

  /** Pick up to two; choosing a third drops the oldest pick. */
  const toggle = (id: string) =>
    setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id].slice(-2)))

  const histories = useMemo(() => agentHistories(sessions), [sessions])
  const agents = useMemo(() => [...new Set(sessions.map((s) => s.agent))].sort(), [sessions])
  const rows = useMemo(() => filterRuns(sessions, { status, agent, query }), [sessions, status, agent, query])

  return (
    <div className="space-y-5">
      <header>
        <h1 className="sn-page-title">Runs</h1>
        <p className="sn-page-sub">Every agent run, newest first. Open one to see each step as a timeline.</p>
        <div className="flex flex-wrap gap-x-4 gap-y-1">
          <Link className="auth-link" to="/app/runs/lifecycle">Session lifecycle</Link>
          <Link className="auth-link" to="/app/runs/recordings">Verify recordings</Link>
          {user?.role === "admin" && <Link className="auth-link" to="/app/runs/feedback">Review feedback</Link>}
        </div>
      </header>

      <div className="overflow-x-auto">
        <Segmented label="View" value={swarm ? 'swarms' : handoff ? 'handoffs' : review ? 'incidents' : family === null ? 'list' : 'families'}
          onChange={(view: string) => setParams(view === 'list' ? {} : view === 'families' ? { family: '' } : { view })}
          options={[{ value: 'list', label: 'Run list' }, { value: 'families', label: 'Run families' },
            { value: 'incidents', label: 'Incidents' }, { value: 'handoffs', label: 'Handoffs' },
            { value: 'swarms', label: 'Swarms' }]} />
      </div>

      {handoff ? <>
        {error && <Notice tone="error">Could not load runs: {error}</Notice>}
        {loaded ? <fieldset hidden={!!error} disabled={!!error} className="min-w-0">
          <RunHandoffs key={JSON.stringify([user?.id, user?.tenant])} sessions={sessions} now={now}
            canWrite={canWrite} from={params.get('from') ?? ''}/>
        </fieldset> : <p>Loading runs…</p>}
      </> : review || swarm ? error ? <Notice tone="error">Could not load runs: {error}</Notice> :
        loaded ? swarm ? <SwarmMonitor key={JSON.stringify([user?.id, user?.tenant])} sessions={sessions} now={now}/> :
          <RunIncidents sessions={sessions} now={now} agents={agents}/> : <p>Loading runs…</p> : <>
      <div className="sn-filters">
        <Segmented
          label="Status"
          value={status}
          onChange={setStatus}
          options={STATUSES.map((s) => ({ value: s.value, label: s.label }))}
        />
        <select className="sn-select" value={agent} onChange={(e) => setAgent(e.target.value)} aria-label="Agent">
          <option value="">All agents</option>
          {agents.map((a) => (
            <option key={a} value={a}>
              {a}
            </option>
          ))}
        </select>
        <label className="sn-search">
          <Search className="w-4 h-4" aria-hidden />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search agent, owner, error…"
            aria-label="Search runs"
          />
        </label>
      </div>

      {picked.length > 0 ? (
        <div className="sn-pickbar" role="status">
          <span>{picked.length === 1 ? 'Pick one more run to compare' : '2 runs picked'}</span>
          <button type="button" className="zf-btn zf-btn-ghost zf-btn-sm" onClick={() => setPicked([])}>
            Clear
          </button>
          <button
            type="button"
            className="zf-btn zf-btn-primary zf-btn-sm"
            disabled={picked.length !== 2}
            onClick={() => navigate(`/app/runs/compare?a=${encodeURIComponent(picked[0])}&b=${encodeURIComponent(picked[1])}`)}
          >
            Compare
          </button>
        </div>
      ) : null}

      {error ? (
        <Notice tone="error">
          Could not load runs: {error}
        </Notice>
      ) : null}

      {family !== null ? loaded ? <RunFamilies sessions={sessions} matches={rows} focus={family}
        select={id => setParams({ family: id })} picked={picked} toggle={toggle} now={now} /> : <p>Loading runs…</p> :
      <div className="glass-panel sn-table-wrap">
        <table className="sn-table">
          <thead>
            <tr>
              <th>
                <span className="sr-only">Compare</span>
              </th>
              <th>Agent</th>
              <th>Status</th>
              <th>Started</th>
              <th>Duration</th>
              <th>Owner</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((s) => (
              <tr key={s.id}>
                <td>
                  <input
                    type="checkbox"
                    checked={picked.includes(s.id)}
                    onChange={() => toggle(s.id)}
                    aria-label={`Pick ${s.agent} run from ${ago(s.created_at)} to compare`}
                  />
                </td>
                <td>
                  <Link to={`/app/runs/${s.id}`} className="sn-table-link">
                    {s.agent}
                  </Link>
                  <span className="sn-table-sub">v{s.agent_version.slice(0, 8)}</span>
                  {canWrite && finished(s.status) && <Link className="auth-link" to={'/app/runs?view=handoffs&from=' + encodeURIComponent(s.id)}>Hand off</Link>}
                  {histories.get(s.agent) ? <OutcomeDots history={histories.get(s.agent)!} /> : null}
                </td>
                <td>
                  <Pill tone={tone(s.status)}>{displayStatus(s)}</Pill>
                  {s.error ? <span className="sn-table-sub">{s.error}</span> : null}
                </td>
                <td title={new Date(s.created_at).toLocaleString()}>{ago(s.created_at)}</td>
                <td>{formatDuration(runDurationMs(s))}</td>
                <td>{s.user_id ?? '–'}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {rows.length === 0 ? (
          <p className="sn-empty p-6">
            {!loaded ? 'Loading…' : sessions.length === 0 ? 'No runs yet.' : 'No runs match these filters.'}
          </p>
        ) : null}
      </div>}
      </>}
    </div>
  )
}
