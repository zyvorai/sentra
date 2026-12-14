// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useEffect, useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import { useAuth } from '../contexts/AuthContext'
import { listShadowRuns, type ShadowRun } from '../api/agentGateway'
import { headline, costLabel, VERDICT_LABEL } from '../lib/shadow'
import { matchReplays, narrow, report, snapshot, type Transition } from '../lib/replayHistory'
import './replayHistory.css'

const labels: Record<Transition, string> = {
  lost: 'Stopped finishing',
  recovered: 'Recovered',
  bothFailed: 'Neither finished',
  bothFinished: 'Both finished',
  error: 'Replay error',
}
const money = (n: number) => '$' + n.toFixed(5)
function save(current: ShadowRun, previous?: ShadowRun) {
  const link = document.createElement('a')
  link.href = URL.createObjectURL(
    new Blob([JSON.stringify(report(current, previous), null, 2)], { type: 'application/json' }),
  )
  link.download = 'replay-summary.json'
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 1000)
}
function Compare({ a, b }: { a: string; b?: string | null }) {
  if (!b || a === b) return null
  return (
    <Link className="auth-link" to={'/app/runs/compare?' + new URLSearchParams({ a, b })}>
      Compare steps
    </Link>
  )
}
function Costs({ data: c }: { data: ReturnType<typeof snapshot>['costs'] }) {
  if (!c.pairs) return <p>No comparable reported costs.</p>
  return (
    <>
      <p>
        Reported cost for {c.pairs} completed pairs · {money(c.before)} → {money(c.after)} ·{' '}
        {costLabel(c.ratio)}
      </p>
      <p>
        Change {money(c.delta)} · {c.increases} increases including {c.newSpend} from zero.
      </p>
    </>
  )
}

function Matched({ previous, current }: { previous: ShadowRun; current: ShadowRun }) {
  const [state, choose] = useState('')
  const [limit, show] = useState(10)
  const result = matchReplays(previous, current)
  if (!result) return null
  const { summary, pairs } = result
  const rows = pairs.filter((p) => !state || p.state === state)
  return (
    <section className="glass-panel rh-card">
      <h2>Same original runs · reference → selected replay</h2>
      <p role="status">
        {summary.matched} matched · {summary.unmatchedBefore} unmatched reference rows ·{' '}
        {summary.unmatchedAfter} unmatched selected rows
      </p>
      {(!snapshot(previous).complete || !snapshot(current).complete) && (
        <p role="alert">Partial comparison. Refresh after both replays finish.</p>
      )}
      {!pairs.length ? (
        <p>No unique shared original sessions with matching versions.</p>
      ) : (
        <>
          <Costs data={summary.costs} />
          <div className="rh-row">
            <button
              className="zf-btn"
              aria-pressed={!state}
              onClick={() => {
                choose('')
                show(10)
              }}
            >
              All pairs
            </button>
            {(Object.keys(labels) as Transition[]).map((k) => (
              <button
                key={k}
                className="zf-btn"
                aria-pressed={state === k}
                onClick={() => {
                  choose(k)
                  show(10)
                }}
              >
                {labels[k]} · {summary.counts[k]}
              </button>
            ))}
          </div>
          {rows.slice(0, limit).map(({ before, after, state, priced }) => (
            <article key={after.baseline_session}>
              <strong>
                {labels[state]} · {after.baseline_session}
              </strong>
              <p>
                {VERDICT_LABEL[before.verdict]} → {VERDICT_LABEL[after.verdict]}
              </p>
              {priced && (
                <p>
                  {money(before.candidate_cost)} → {money(after.candidate_cost)}
                </p>
              )}
              {before.candidate_session && (
                <Compare a={before.candidate_session} b={after.candidate_session} />
              )}
            </article>
          ))}
          {!rows.length && <p>No matching transitions.</p>}
          {limit < rows.length && (
            <button className="zf-btn" onClick={() => show(limit + 10)}>
              More pairs
            </button>
          )}
        </>
      )}
    </section>
  )
}

function Investigation({ run }: { run: ShadowRun }) {
  const [query, search] = useState('')
  const [filter, select] = useState('')
  const [limit, show] = useState(15)
  const rows = narrow(run.items, filter, query)
  return (
    <section className="glass-panel rh-card">
      <h2>Selected replay · {rows.length} matching results</h2>
      <div className="rh-row">
        <select
          aria-label="Result filter"
          className="sn-input"
          value={filter}
          onChange={(e) => {
            select(e.target.value)
            show(15)
          }}
        >
          <option value="">All verdicts</option>
          <option value="unfinished">Unfinished or error</option>
          <option value="increase">Cost increased</option>
          {Object.entries(VERDICT_LABEL).map(([v, label]) => (
            <option key={v} value={v}>
              {label}
            </option>
          ))}
        </select>
        <input
          type="search"
          className="sn-input"
          aria-label="Search results"
          placeholder="Run ID, original version or note"
          value={query}
          onChange={(e) => {
            search(e.target.value)
            show(15)
          }}
        />
      </div>
      {rows.slice(0, limit).map((item, i) => (
        <article key={item.baseline_session + '-' + i}>
          <strong>
            {VERDICT_LABEL[item.verdict]} · {item.baseline_version}
          </strong>
          <p>
            {item.baseline_status} → {item.candidate_status || 'Unavailable'}{' '}
            {item.similarity != null && ' · Word overlap ' + (item.similarity * 100).toFixed(1) + '%'}
          </p>
          {item.note && (
            <details>
              <summary>Replay note</summary>
              <p>{item.note}</p>
            </details>
          )}
          <div className="rh-row">
            <Link className="auth-link" to={'/app/runs/' + encodeURIComponent(item.baseline_session)}>
              Original · {item.baseline_session}
            </Link>
            {item.candidate_session && (
              <Link className="auth-link" to={'/app/runs/' + encodeURIComponent(item.candidate_session)}>
                Replay
              </Link>
            )}
            <Compare a={item.baseline_session} b={item.candidate_session} />
          </div>
        </article>
      ))}
      {rows.length > limit && (
        <button className="zf-btn" onClick={() => show(limit + 15)}>
          More results
        </button>
      )}
    </section>
  )
}

function History({ runs }: { runs: ShadowRun[] }) {
  const [params] = useSearchParams()
  const agents = [...new Set(runs.map((r) => r.agent))].sort()
  const [agent, setAgent] = useState(params.get('agent') || agents[0] || '')
  const [id, select] = useState(params.get('replay') || '')
  const [ref, reference] = useState('')
  const choices = runs.filter((r) => r.agent === agent)
  const current = id ? choices.find((r) => r.id === id) : choices[0]
  const previous = choices.find((r) => r.id === ref)
  const options = choices.map((r) => (
    <option key={r.id} value={r.id}>
      {r.started_at} · {r.candidate_version} · {r.status} · {r.id.slice(0, 8)}
    </option>
  ))
  if (!runs.length) return <p>No replay history yet. Start a replay from version history.</p>
  return (
    <>
      <section className="glass-panel rh-card">
        <h2>Replay selection</h2>
        <label>
          Agent
          <select
            className="sn-input"
            value={agent}
            onChange={(e) => {
              setAgent(e.target.value)
              select('')
              reference('')
            }}
          >
            {!agents.includes(agent) && <option value={agent}>Unavailable</option>}
            {agents.map((a) => (
              <option key={a}>{a}</option>
            ))}
          </select>
        </label>
        <label>
          Selected replay
          <select
            className="sn-input"
            value={current?.id || ''}
            onChange={(e) => {
              select(e.target.value)
              reference('')
            }}
          >
            {!current && <option value="">Choose a replay</option>}
            {options}
          </select>
        </label>
        {current ? (
          <>
            <label>
              Reference replay
              <select className="sn-input" value={ref} onChange={(e) => reference(e.target.value)}>
                <option value="">No comparison</option>
                {options.filter((o) => o.props.value !== current.id)}
              </select>
            </label>
            <p>{headline(current)}</p>
            <p>Original → selected replay</p>
            <Costs data={snapshot(current).costs} />
            <p>
              Costs include only pairs where both runs completed. Zero can also mean no cost was
              reported. Replay writes are refused, so investigate unfinished runs before attributing them
              to a version change.
            </p>
            <button className="zf-btn" onClick={() => save(current, previous)}>
              Export full summary
            </button>
          </>
        ) : (
          <p role="alert">Requested replay unavailable. Choose another replay or agent.</p>
        )}
      </section>
      {previous && current && (
        <Matched key={JSON.stringify([previous.id, current.id])} previous={previous} current={current} />
      )}
      {current && <Investigation key={current.id} run={current} />}
    </>
  )
}

function Page() {
  const [runs, set] = useState<ShadowRun[] | null>(null)
  const [error, fail] = useState(false)
  const [revision, reload] = useState(0)
  useEffect(() => {
    let live = true
    listShadowRuns()
      .then((r) => {
        if (live) set(r.items)
      })
      .catch(() => {
        if (live) fail(true)
      })
    return () => {
      live = false
    }
  }, [revision])
  return (
    <div className="rh-page">
      <h1 className="sn-page-title">Replay history</h1>
      <div className="rh-row">
        <Link className="auth-link" to="/app/runs/rollout">
          Rollout review
        </Link>
        <button
          className="zf-btn"
          disabled={!runs && !error}
          onClick={() => {
            set(null)
            fail(false)
            reload(revision + 1)
          }}
        >
          {error ? 'Retry' : 'Refresh and reset'}
        </button>
      </div>
      {error ? (
        <p role="alert">Unable to load replay history.</p>
      ) : runs ? (
        <History runs={runs} />
      ) : (
        <p>Loading replays…</p>
      )}
    </div>
  )
}

export default function ReplayHistory() {
  const { user } = useAuth()
  return user?.role === 'admin' ? <Page /> : <p role="alert">Administrator access required.</p>
}
