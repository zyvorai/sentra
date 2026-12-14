// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router'
import { getSession, listSessions, sessionAction } from '../api/agents'
import { usePermissions } from '../hooks/usePermissions'
import { useAuth } from '../contexts/AuthContext'
import {
  batchLimit,
  blocked,
  candidates,
  execute,
  required,
  review,
  type Action,
  type Candidate,
  type Result,
} from '../lib/sessionPower'
import '../styles/agent-insights.css'

type Phase = 'select' | 'checking' | 'review' | 'applying' | 'done'
const label = { hibernate: 'Hibernate', resume: 'Resume' }

function Identity({ row }: { row: Candidate }) {
  return (
    <>
      <Link className="auth-link" to={'/app/sessions/' + encodeURIComponent(row.id)}>
        {row.agent} · {row.agent_version}
      </Link>
      <p>{row.id}</p>
      <p>Owner · {row.user_id ?? 'Unspecified'}</p>
    </>
  )
}

function Deadline({ row }: { row: Candidate }) {
  if (row.expires_at == null) return <>No reported deadline</>
  const expiry = Date.parse(row.expires_at)
  if (!Number.isFinite(expiry)) return <>Invalid deadline</>
  return (
    <>
      {new Date(expiry).toLocaleString()}
      {expiry <= Date.now() + 900000 && (
        <p>{expiry <= Date.now() ? 'Deadline passed' : 'Within 15 minutes'}</p>
      )}
    </>
  )
}

function Picker({
  rows,
  action,
  picked,
  setPicked,
  canWrite,
}: {
  rows: Candidate[]
  action: Action
  picked: Candidate[]
  setPicked: (rows: Candidate[]) => void
  canWrite: boolean
}) {
  const [agent, setAgent] = useState('')
  const [query, setQuery] = useState('')
  const [eligible, onlyEligible] = useState(true)
  const [limit, setLimit] = useState(25)
  const now = Date.now()
  const agents = Array.from(new Set(rows.map((r) => r.agent))).sort()
  const term = query.trim().toLowerCase()
  const matches = rows.filter(
    (row) =>
      (!agent || agent === row.agent) &&
      (!eligible || !blocked(row, action, now)) &&
      [row.id, row.agent, row.agent_version, row.user_id].some((v) => v?.toLowerCase().includes(term)),
  )
  const visible = matches.slice(0, limit)
  const ids = new Set(picked.map((row) => row.id))
  const hidden = picked.filter((row) => !visible.includes(row)).length
  const available = visible
    .filter((row) => !ids.has(row.id) && !blocked(row, action, now))
    .slice(0, batchLimit - picked.length)
  return (
    <>
      <div className="insight-fields">
        <label>
          Agent
          <select
            className="sn-input"
            value={agent}
            onChange={(e) => {
              setAgent(e.target.value)
              setLimit(25)
            }}
          >
            <option value="">All agents</option>
            {agents.map((a) => (
              <option key={a}>{a}</option>
            ))}
          </select>
        </label>
        <label>
          Search
          <input
            className="sn-input"
            type="search"
            placeholder="ID, agent, version or owner"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value)
              setLimit(25)
            }}
          />
        </label>
      </div>
      <label>
        <input type="checkbox" checked={eligible} onChange={(e) => onlyEligible(e.target.checked)} />{' '}
        Eligible sessions only
      </label>
      <p role="status">
        {matches.length} matches · {picked.length} selected · {hidden} selected outside this view
      </p>
      {canWrite && (
        <div className="insight-line">
          <button
            className="zf-btn"
            disabled={!available.length}
            onClick={() => setPicked([...picked, ...available])}
          >
            Select visible ({available.length})
          </button>
          <button className="zf-btn" disabled={!picked.length} onClick={() => setPicked([])}>
            Clear selection
          </button>
        </div>
      )}
      {visible.length > 0 && (
        <div className="insight-scroll" tabIndex={0} role="region" aria-label="Sessions">
          <table>
            <thead>
              <tr>
                {canWrite && <th>Select</th>}
                <th>Session</th>
                <th>State</th>
                <th>Updated</th>
                <th>Expiry</th>
                <th>Eligibility</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((row) => {
                const reason = blocked(row, action, now)
                const selected = ids.has(row.id)
                return (
                  <tr key={row.id}>
                    {canWrite && (
                      <td>
                        <input
                          type="checkbox"
                          aria-label={'Select ' + row.id}
                          checked={selected}
                          disabled={!selected && (!!reason || picked.length >= batchLimit)}
                          onChange={() =>
                            setPicked(
                              selected ? picked.filter((r) => r.id !== row.id) : [...picked, row],
                            )
                          }
                        />
                      </td>
                    )}
                    <td>
                      <Identity row={row} />
                    </td>
                    <td>{row.status}</td>
                    <td>{new Date(row.updated_at).toLocaleString()}</td>
                    <td>
                      <Deadline row={row} />
                    </td>
                    <td>{reason || 'Eligible'}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
      {matches.length > limit && (
        <button className="zf-btn" onClick={() => setLimit(limit + 25)}>
          Show more sessions
        </button>
      )}
    </>
  )
}

function Batch({ canWrite }: { canWrite: boolean }) {
  const [action, setAction] = useState<Action>('hibernate')
  const [rows, setRows] = useState<Candidate[]>()
  const [picked, setPicked] = useState<Candidate[]>([])
  const [phase, setPhase] = useState<Phase>('select')
  const [plan, setPlan] = useState<Result[]>([])
  const [results, setResults] = useState<Result[]>([])
  const [error, setError] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [revision, reload] = useState(0)
  const task = useRef<AbortController | null>(null)

  useEffect(() => {
    let active = true
    listSessions()
      .then((res) => {
        if (active) setRows(candidates(res.items))
      })
      .catch(() => {
        if (active) setError(true)
      })
    return () => {
      active = false
      task.current?.abort()
    }
  }, [revision])

  function reset() {
    setError(false)
    setRows(undefined)
    setPicked([])
    setPlan([])
    setResults([])
    setStopping(false)
    setPhase('select')
    reload((v) => v + 1)
  }
  const ready = plan.filter((r) => r.state === 'ready').map((r) => r.row)
  async function run() {
    if (task.current || !canWrite || !['select', 'review'].includes(phase)) return
    const controller = new AbortController()
    task.current = controller
    setError(false)
    try {
      if (phase === 'select') {
        setPhase('checking')
        const checked = await review(picked, action, getSession, controller.signal)
        if (controller.signal.aborted) return
        setPlan(checked)
        setPhase('review')
      } else {
        setPhase('applying')
        await execute(ready, action, getSession, sessionAction, controller.signal, (r) =>
          setResults((old) => [...old, r]),
        )
        setPhase('done')
      }
    } catch {
      setError(true)
      setPhase('done')
    } finally {
      task.current = null
    }
  }
  const confirmed = results.filter((r) => r.state === 'confirmed').length
  return (
    <div className="insights space-y-5">
      <header className="insight-line">
        <div>
          <h1 className="sn-page-title">Hibernate or resume</h1>
          <p className="sn-page-sub">
            Review up to {batchLimit} sessions and apply one action at a time.
          </p>
        </div>
        <Link className="auth-link" to="/app/runs/lifecycle">
          Session lifecycle
        </Link>
        <Link className="auth-link" to="/app/sessions">
          All sessions
        </Link>
      </header>
      <section className="glass-panel insight-panel">
        {!canWrite && <p>Read-only access. You can inspect session eligibility.</p>}
        {phase === 'select' ? (
          <div className="insight-line">
            <label>
              Action{' '}
              <select
                className="sn-input"
                value={action}
                onChange={(e) => {
                  setAction(e.target.value as Action)
                  setPicked([])
                }}
              >
                <option value="hibernate">Hibernate</option>
                <option value="resume">Resume</option>
              </select>
            </label>
            <button className="zf-btn" disabled={!rows && !error} onClick={reset}>
              Refresh and clear selection
            </button>
          </div>
        ) : (
          <h2>
            {label[action]} · {picked.length} selected
          </h2>
        )}
        <p>
          {action === 'hibernate'
            ? 'Hibernate checkpoints the guest, snapshots the sandbox and pauses execution.'
            : 'Resume restarts execution in the hibernated sandbox and may consume compute resources.'}{' '}
          Expiry continues during hibernation.
        </p>
        {error && (
          <p role="alert">
            {phase === 'select'
              ? 'Could not load sessions.'
              : 'Batch interrupted. Check the current session states before retrying.'}
          </p>
        )}
        {phase === 'select' && (
          <>
            {!rows && !error && <p role="status">Loading sessions…</p>}
            {rows && (
              <>
                <p>
                  {rows.filter((r) => r.status === required[action]).length} {required[action]} ·{' '}
                  {rows.filter((r) => r.status === 'hibernating').length} hibernating. Only running,
                  hibernating and hibernated sessions appear here.
                </p>
                <Picker
                  key={action}
                  rows={rows}
                  action={action}
                  picked={picked}
                  setPicked={setPicked}
                  canWrite={canWrite}
                />
                {canWrite && (
                  <button className="zf-btn zf-btn-primary" disabled={!picked.length} onClick={run}>
                    Review selection ({picked.length})
                  </button>
                )}
              </>
            )}
          </>
        )}
        {phase === 'checking' && <p role="status">Checking selected sessions without changing them…</p>}
        {phase === 'review' && (
          <p role="status">
            {ready.length} ready · {plan.length - ready.length} skipped. Only ready sessions will be
            sent. Each will be checked again immediately before its action.
          </p>
        )}
        {phase === 'applying' && (
          <div className="insight-line">
            <p role="status">
              {results.length} of {ready.length} processed
            </p>
            <button
              className="zf-btn"
              disabled={stopping}
              onClick={() => {
                setStopping(true)
                task.current?.abort()
              }}
            >
              {stopping ? 'Stopping…' : 'Stop remaining'}
            </button>
          </div>
        )}
        {phase === 'done' && (
          <p role="status">
            {confirmed} confirmed · {picked.length - confirmed} skipped, stopped or unconfirmed
          </p>
        )}
        {plan.length > 0 && (
          <div className="insight-scroll" role="region" aria-label="Batch review" tabIndex={0}>
            <table>
              <thead>
                <tr>
                  <th>Session</th>
                  <th>Selected state</th>
                  <th>Expiry</th>
                  <th>Result</th>
                </tr>
              </thead>
              <tbody>
                {plan.map((item) => {
                  const result = results.find((r) => r.row.id === item.row.id)
                  return (
                    <tr key={item.row.id}>
                      <td>
                        <Identity row={item.row} />
                      </td>
                      <td>{item.row.status}</td>
                      <td>
                        <Deadline row={item.row} />
                      </td>
                      <td>
                        {result?.reason ??
                          (item.state === 'ready' && phase === 'applying' ? 'Pending' : item.reason)}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
        {(phase === 'review' || phase === 'applying') && (
          <p>
            Leaving this page stops remaining actions. Sent requests can still finish. An unconfirmed
            response stops the queue. Completed actions stay in effect.
          </p>
        )}
        {phase === 'review' && (
          <div className="insight-line">
            <button
              className="zf-btn"
              onClick={() => {
                setPlan([])
                setPhase('select')
              }}
            >
              Edit selection
            </button>
            <button className="zf-btn zf-btn-primary" disabled={!ready.length} onClick={run}>
              Confirm {action} ({ready.length})
            </button>
          </div>
        )}
        {phase === 'done' && (
          <button className="zf-btn" onClick={reset}>
            Refresh for another batch
          </button>
        )}
      </section>
    </div>
  )
}

export default function SessionPower() {
  const { user } = useAuth()
  const { canWrite } = usePermissions()
  return <Batch key={JSON.stringify([user?.username, canWrite])} canWrite={canWrite} />
}
