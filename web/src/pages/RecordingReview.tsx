// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router'
import { getSessionRecording, listSessions, verifyRecording } from '../api/agents'
import { auditLink } from '../lib/auditInvestigation'
import {
  checkRecordings,
  inventory,
  labels,
  limit,
  needsReview,
  parseKey,
  retryable,
  totals,
  type Run,
  type Result,
} from '../lib/recordingReview'
import '../styles/agent-insights.css'

function save(summary: ReturnType<typeof totals>) {
  const link = document.createElement('a')
  link.href = URL.createObjectURL(
    new Blob([JSON.stringify(summary, null, 2)], { type: 'application/json' }),
  )
  link.download = 'sentra-recording-counts.json'
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 1000)
}

function Picker({ start }: { start: (runs: Run[], key: string) => void }) {
  const [runs, setRuns] = useState<Run[]>()
  const [error, setError] = useState(false)
  const [revision, reload] = useState(0)
  const [query, setQuery] = useState('')
  const [status, setStatus] = useState('')
  const [agent, setAgent] = useState('')
  const [raw, setRaw] = useState('')
  const [picked, setPicked] = useState<Run[]>([])
  const [count, show] = useState(25)
  useEffect(() => {
    let active = true
    listSessions()
      .then((response) => {
        if (active) setRuns(inventory(response.items))
      })
      .catch(() => {
        if (active) setError(true)
      })
    return () => {
      active = false
    }
  }, [revision])
  const key = parseKey(raw)
  const items = runs ?? []
  const term = query.trim().toLowerCase()
  const matches = items.filter(
    (r) =>
      (!agent || r.agent === agent) &&
      (!status || r.status === status) &&
      [r.id, r.agent, r.agent_version].some((v) => v.toLowerCase().includes(term)),
  )
  const visible = matches.slice(0, count)
  const available = visible.filter((r) => !picked.includes(r)).slice(0, limit - picked.length)
  function options(values: string[]) {
    return Array.from(new Set(values))
      .sort()
      .map((v) => <option key={v}>{v}</option>)
  }
  return (
    <section className="glass-panel insight-panel">
      <h2>Select up to {limit} runs</h2>
      {error && <p role="alert">Unable to load a consistent session list.</p>}
      {!runs && !error && <p role="status">Loading sessions…</p>}
      <div className="insight-fields">
        <label>
          Agent
          <select className="sn-input" value={agent} onChange={(e) => setAgent(e.target.value)}>
            <option value="">All agents</option>
            {options(items.map((r) => r.agent))}
          </select>
        </label>
        <label>
          State
          <select className="sn-input" value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="">All states</option>
            {options(items.map((r) => r.status))}
          </select>
        </label>
        <label>
          Find a run
          <input
            className="sn-input"
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="ID, agent or version"
          />
        </label>
      </div>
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
        <button
          className="zf-btn"
          disabled={!runs && !error}
          onClick={() => {
            setRuns(undefined)
            setError(false)
            setPicked([])
            setAgent('')
            setStatus('')
            reload(revision + 1)
          }}
        >
          Refresh and clear
        </button>
      </div>
      <p role="status">
        {matches.length} matches · {picked.length} selected ·{' '}
        {picked.filter((r) => !visible.includes(r)).length} selected outside this view
      </p>
      {visible.length > 0 && (
        <div
          className="insight-scroll"
          role="region"
          aria-label="Available recordings by run"
          tabIndex={0}
        >
          <table>
            <thead>
              <tr>
                <th>Select</th>
                <th>Agent</th>
                <th>Version</th>
                <th>State</th>
                <th>Created</th>
                <th>Run ID</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((r) => {
                const checked = picked.includes(r)
                return (
                  <tr key={r.id}>
                    <td>
                      <input
                        type="checkbox"
                        checked={checked}
                        aria-label={'Select ' + r.id}
                        disabled={!checked && picked.length >= limit}
                        onChange={() =>
                          setPicked(checked ? picked.filter((v) => v !== r) : [...picked, r])
                        }
                      />
                    </td>
                    <td>{r.agent}</td>
                    <td>{r.agent_version}</td>
                    <td>{r.status}</td>
                    <td>{new Date(r.created_at).toLocaleString()}</td>
                    <td>{r.id}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
      {matches.length > count && (
        <button className="zf-btn" onClick={() => show(count + 25)}>
          Show more runs
        </button>
      )}
      <label>
        Expected signer public key (optional)
        <input
          className="sn-input"
          type="text"
          spellCheck={false}
          autoComplete="off"
          placeholder="64 hexadecimal characters"
          value={raw}
          aria-invalid={key === null}
          onChange={(e) => setRaw(e.target.value)}
        />
      </label>
      {key === null && (
        <p role="alert">Enter a 64-character hexadecimal public key or clear the field.</p>
      )}
      <p>
        Use a public key obtained independently from your operator. Without one, a valid signature alone
        cannot establish the signer’s identity.
      </p>
      {picked.length > 0 && (
        <details>
          <summary>Selected runs ({picked.length})</summary>
          {picked.map((r) => (
            <p key={r.id}>
              {r.agent} · {r.agent_version} · {r.id}
            </p>
          ))}
        </details>
      )}
      <p>
        Starting a check exports each masked recording and sends it to Sentra for verification. The
        runtime logs each successful export, so later recordings may have additional steps.
      </p>
      <button
        className="zf-btn zf-btn-primary"
        disabled={!picked.length || key === null}
        onClick={() => key !== null && start(picked, key)}
      >
        Verify selected ({picked.length})
      </button>
    </section>
  )
}

function Finding({ row, pin }: { row: Result; pin: string }) {
  const { run } = row
  return (
    <article className="insight-incident space-y-2">
      <div className="insight-line">
        <strong>
          {run.agent} · {run.agent_version}
        </strong>
        <strong>{labels[row.state]}</strong>
      </div>
      <p>
        {run.id} · {new Date(row.at).toLocaleString()}
      </p>
      {row.state === 'valid' && (
        <>
          {pin && row.signer !== pin ? (
            <p role="alert">Unexpected signer</p>
          ) : (
            <p>{pin ? 'Expected signer matched' : 'Signer identity not checked'}</p>
          )}
          <p>
            {row.steps.journal} journal · {row.steps.event} events · {row.steps.approval} approvals
          </p>
          {!row.steps.total && <p>No recorded steps.</p>}
          {!!(row.steps.sequenceErrors || row.steps.timeErrors) && (
            <p role="alert">
              {row.steps.sequenceErrors} unexpected step numbers · {row.steps.timeErrors} invalid or
              decreasing timestamps
            </p>
          )}
          <details>
            <summary>Signer and digest</summary>
            <p>Public key</p>
            <code>{row.signer}</code>
            <p>Digest</p>
            <code>{row.digest}</code>
          </details>
        </>
      )}
      <div className="insight-legend">
        <Link className="auth-link" to={'/app/runs/' + encodeURIComponent(run.id)}>
          Run details
        </Link>
        <Link className="auth-link" to={auditLink(run.id)}>
          Audit trail
        </Link>
        <Link className="auth-link" to={'/app/merion/' + encodeURIComponent(run.id)}>
          Open replay
        </Link>
      </div>
    </article>
  )
}

export default function RecordingReview() {
  const [pin, setPin] = useState('')
  const [results, setResults] = useState<Result[]>([])
  const [batch, setBatch] = useState<Run[]>([])
  const [busy, setBusy] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [filter, setFilter] = useState('')
  const [error, setError] = useState(false)
  const task = useRef<AbortController | null>(null)
  useEffect(() => () => task.current?.abort(), [])
  async function check(runs: Run[], key: string) {
    if (task.current) return
    const controller = new AbortController()
    task.current = controller
    setBusy(true)
    setError(false)
    setStopping(false)
    setFilter('')
    setPin(key)
    if (!batch.length) setBatch(runs)
    const ids = new Set(runs.map((r) => r.id))
    setResults((old) => old.filter((r) => !ids.has(r.run.id)))
    try {
      await checkRecordings(runs, getSessionRecording, verifyRecording, controller.signal, (row) =>
        setResults((old) => [...old, row]),
      )
    } catch {
      setError(true)
    } finally {
      task.current = null
      setBusy(false)
    }
  }
  const summary = totals(results, pin)
  const retry = results.filter(retryable).map((r) => r.run)
  const visible = results.filter((r) =>
    filter === 'attention' ? needsReview(r, pin) : !filter || filter === r.state,
  )
  return (
    <div className="insights space-y-5">
      <header className="insight-line">
        <div>
          <h1 className="sn-page-title">Recording verification</h1>
          <p className="sn-page-sub">
            Check signatures, run identity and step ordering across agent recordings.
          </p>
        </div>
        <Link className="auth-link" to="/app/runs">
          All runs
        </Link>
        <Link className="auth-link" to="/app/agent-audit">
          Agent audit trail
        </Link>
      </header>
      {!batch.length ? (
        <Picker start={check} />
      ) : (
        <>
          <section className="glass-panel insight-panel">
            <h2 role="status">
              {results.length} of {batch.length} results · {summary.attention} need review
            </h2>
            {error && <p role="alert">The check was interrupted. Start a new selection to continue.</p>}
            <p>
              {summary.counts.valid} valid signatures · {summary.distinctSigners} distinct signers ·{' '}
              {pin ? summary.unexpected + ' unexpected signers' : 'No expected signer supplied'}
            </p>
            <p>
              Steps from valid, matching recordings · {summary.sources.journal} journal ·{' '}
              {summary.sources.event} events · {summary.sources.approval} approvals
            </p>
            <p>
              Step checks flag numbering and timestamp issues. They cannot establish whether every action
              was recorded. Unavailable recordings may reflect host configuration, access or network
              issues.
            </p>
            {busy ? (
              <button
                className="zf-btn"
                disabled={stopping}
                onClick={() => {
                  task.current?.abort()
                  setStopping(true)
                }}
              >
                {stopping ? 'Stopping…' : 'Stop remaining'}
              </button>
            ) : (
              <div className="insight-line">
                <button
                  className="zf-btn"
                  onClick={() => {
                    setBatch([])
                    setResults([])
                    setPin('')
                  }}
                >
                  New selection
                </button>
                {retry.length > 0 && (
                  <button className="zf-btn" onClick={() => check(retry, pin)}>
                    Re-export and retry ({retry.length})
                  </button>
                )}
                <button className="zf-btn" disabled={error} onClick={() => save(summary)}>
                  Export aggregate JSON
                </button>
              </div>
            )}
          </section>
          <section className="glass-panel insight-panel">
            <div className="insight-line">
              <h2>Results</h2>
              <select
                aria-label="Result filter"
                className="sn-input"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
              >
                <option value="">All outcomes</option>
                <option value="attention">Needs review</option>
                {Object.entries(labels).map(([state, label]) => (
                  <option key={state} value={state}>
                    {label} ({summary.counts[state as Result['state']]})
                  </option>
                ))}
              </select>
            </div>
            {!visible.length && <p>No matching results yet.</p>}
            {visible.map((row) => (
              <Finding key={row.run.id} row={row} pin={pin} />
            ))}
          </section>
        </>
      )}
    </div>
  )
}
