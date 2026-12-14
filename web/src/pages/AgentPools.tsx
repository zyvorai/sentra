// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router'
import { useAuth } from '../contexts/AuthContext'
import { apiGet } from '../api/client'
import { agentPath } from '../api/agentGateway'
import type { AgentRecord } from '../api/agents'
import {
  measure,
  scan,
  scenario,
  selectAgents,
  summary,
  type Result,
  type Pool,
  type Measurement,
} from '../lib/agentPools'
import './agentPools.css'

function download(data: unknown) {
  const link = document.createElement('a')
  link.href = URL.createObjectURL(
    new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }),
  )
  link.download = 'agent-pool-summary.json'
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 1000)
}

function Card({ row }: { row: Measurement }) {
  const { pool: p } = row
  const [filter, set] = useState('')
  const members = row.members.filter((m) => !filter || (filter === 'slow' ? m.slow : m.state === filter))
  return (
    <article className="glass-panel ap-panel">
      <h2>
        {p.agent} · {p.agent_version}
      </h2>
      <p>
        {new Date(row.at).toLocaleString()} · {p.ready} ready of {p.desired} desired · {p.reconciling}{' '}
        reconciling · {p.claiming} claiming
      </p>
      {!!p.desired && (
        <meter aria-label="Ready vs desired" max={p.desired} value={Math.min(p.ready, p.desired)} />
      )}
      <p>
        {row.shortage} short · {row.surplus} surplus · {row.slow} slow · {row.unknown} without a valid
        age
      </p>
      {row.drift ? (
        <p role="alert">
          Version or target differs from the registry snapshot. Refresh the registry before planning this
          agent.
        </p>
      ) : (
        <p>
          Burst estimate · {row.warm} warm · {row.cold} without a ready sandbox · {row.excess} above
          concurrency limit
        </p>
      )}
      <details>
        <summary>Inspect sandboxes ({p.sandboxes.length})</summary>
        <select
          className="sn-input"
          aria-label={'Sandbox filter for ' + p.agent}
          value={filter}
          onChange={(e) => set(e.target.value)}
        >
          <option value="">All states</option>
          <option value="ready">Ready</option>
          <option value="claiming">Claiming</option>
          <option value="reconciling">Reconciling</option>
          <option value="slow">Slow transitions</option>
        </select>
        {members.length === 0 && <p>No matching sandboxes.</p>}
        {members.map((m) => (
          <div key={m.sandbox_id} className="ap-member">
            <code>{m.sandbox_id}</code>
            <p>
              {m.state} · {m.age === null ? 'Age unavailable' : m.age + ' min since update'}{' '}
              {m.slow ? '· Slow transition' : ''}
            </p>
            {m.claimed_by && (
              <Link className="auth-link" to={'/app/runs/' + encodeURIComponent(m.claimed_by)}>
                Open claiming run
              </Link>
            )}
          </div>
        ))}
      </details>
    </article>
  )
}

function Planner({ agents }: { agents: AgentRecord[] }) {
  const [query, search] = useState('')
  const [configured, configure] = useState(true)
  const [minutes, setMinutes] = useState('5')
  const [burst, setBurst] = useState('5')
  const [results, save] = useState(new Map<string, Result>())
  const [busy, loading] = useState(false)
  const [started, start] = useState(false)
  const [filter, choose] = useState('')
  const [limit, show] = useState(15)
  const controller = useRef<AbortController | null>(null)
  useEffect(() => () => controller.current?.abort(), [])
  const scope = selectAgents(agents, query, configured)
  const missing = scope.filter((a) => !results.get(a.name)?.pool)
  const failed = missing.filter((a) => results.has(a.name))
  const input = scenario(minutes, burst)
  const rows = scope.flatMap((agent) => {
    const result = results.get(agent.name)
    const row = result && input && measure(result, agent, input.minutes, input.burst)
    return row ? [row] : []
  })
  const totals = summary(rows)
  const visible = rows.filter(
    (r) =>
      !filter ||
      (filter === 'short' && r.shortage > 0) ||
      (filter === 'slow' && r.slow > 0) ||
      (filter === 'drift' && r.drift) ||
      (filter === 'cold' && !!r.cold),
  )
  function reset() {
    save(new Map())
    start(false)
    choose('')
    show(15)
  }
  async function run(retry: boolean) {
    const next = new AbortController()
    controller.current = next
    if (!retry) reset()
    loading(true)
    start(true)
    const names = (retry ? missing : scope).map((a) => a.name)
    await scan(
      names,
      next.signal,
      (name, signal) => apiGet<Pool>(agentPath('agents', name, 'warm-pool'), signal),
      (r) => save((prev) => new Map(prev).set(r.name, r)),
    )
    if (controller.current === next) loading(false)
  }
  return (
    <>
      <section className="glass-panel ap-panel">
        <h2>Choose agents</h2>
        <input
          className="sn-input"
          disabled={busy}
          type="search"
          aria-label="Agent or owner"
          placeholder="Agent or owner"
          value={query}
          onChange={(e) => {
            reset()
            search(e.target.value)
          }}
        />
        <label>
          <input
            type="checkbox"
            disabled={busy}
            checked={configured}
            onChange={(e) => {
              reset()
              configure(e.target.checked)
            }}
          />{' '}
          Only agents with a warm pool target
        </label>
        <div className="ap-controls">
          <button
            className="zf-btn zf-btn-primary"
            disabled={busy || !scope.length}
            onClick={() => void run(false)}
          >
            Check {scope.length} agents
          </button>
          {busy ? (
            <button className="zf-btn" onClick={() => controller.current?.abort()}>
              Stop
            </button>
          ) : (
            started &&
            !!missing.length && (
              <button className="zf-btn" onClick={() => void run(true)}>
                Retry missing ({missing.length})
              </button>
            )
          )}
        </div>
        {started && (
          <p role="status">
            {scope.length - missing.length} of {scope.length} verified · {failed.length} unavailable ·{' '}
            {missing.length - failed.length} pending or skipped
          </p>
        )}
        {!!failed.length && (
          <details>
            <summary>Unavailable or inconsistent responses</summary>
            {failed.map((a) => (
              <p key={a.name}>{a.name}</p>
            ))}
          </details>
        )}
      </section>
      <section className="glass-panel ap-panel">
        <h2>Burst planner</h2>
        <div className="ap-controls">
          <label>
            Starts per agent
            <input
              className="sn-input"
              inputMode="numeric"
              value={burst}
              onChange={(e) => setBurst(e.target.value)}
            />
          </label>
          <label>
            Slow transition after (minutes)
            <input
              className="sn-input"
              inputMode="numeric"
              value={minutes}
              onChange={(e) => setMinutes(e.target.value)}
            />
          </label>
        </div>
        <p>
          Assumes idle agents, simultaneous starts and no replenishment. Uses the configured concurrency
          cap. Only ready sandboxes count. Slow means a claiming or reconciling record has gone without
          an update for the selected interval.
        </p>
        {!input ? (
          <p role="alert">Use whole numbers from 1 to 99999.</p>
        ) : (
          !!rows.length && (
            <>
              <h2>
                {totals.ready} ready · {totals.desired} desired
              </h2>
              <p>
                {totals.shortage} short · {totals.surplus} surplus · {totals.slow} slow transitions ·{' '}
                {totals.claiming} claiming · {totals.reconciling} reconciling
              </p>
              <p>
                Across {totals.observed - totals.drift} agents with matching registrations ·{' '}
                {totals.warm} warm starts · {totals.cold} without a ready sandbox · {totals.excess} above
                concurrency limits
              </p>
              {!!missing.length && <p>Partial results. Missing agents are excluded from totals.</p>}
              <button
                className="zf-btn"
                disabled={busy}
                onClick={() =>
                  download({
                    scope: scope.length,
                    unavailable: failed.length,
                    skipped: missing.length - failed.length,
                    ...input,
                    ...totals,
                  })
                }
              >
                Export aggregate counts
              </button>
            </>
          )
        )}
      </section>
      {input && !!rows.length && (
        <>
          <select
            aria-label="Pool filter"
            className="sn-input"
            value={filter}
            onChange={(e) => {
              choose(e.target.value)
              show(15)
            }}
          >
            <option value="">All verified pools</option>
            <option value="short">Below target</option>
            <option value="slow">Slow transitions</option>
            <option value="drift">Registry mismatch</option>
            <option value="cold">Burst shortfall</option>
          </select>
          {!visible.length && <p>No matching pools.</p>}
          {visible.slice(0, limit).map((r) => (
            <Card key={r.pool.agent} row={r} />
          ))}
          {visible.length > limit && (
            <button className="zf-btn" onClick={() => show(limit + 15)}>
              Show more pools
            </button>
          )}
        </>
      )}
    </>
  )
}

function Page() {
  const [agents, set] = useState<AgentRecord[] | null>(null)
  const [error, fail] = useState(false)
  const [revision, reload] = useState(0)
  useEffect(() => {
    const c = new AbortController()
    apiGet<{ items: AgentRecord[] }>('/api/agents', c.signal)
      .then((r) => {
        if (!c.signal.aborted) set(r.items)
      })
      .catch(() => {
        if (!c.signal.aborted) fail(true)
      })
    return () => c.abort()
  }, [revision])
  return (
    <div className="ap-page">
      <h1 className="sn-page-title">Agent warm pools</h1>
      <div className="ap-controls">
        <Link className="auth-link" to="/app/agent-insights/startup">Startup performance ↗</Link>
        <Link className="auth-link" to="/app/agents">
          Registry
        </Link>
        <button
          className="zf-btn"
          disabled={!agents && !error}
          onClick={() => {
            set(null)
            fail(false)
            reload(revision + 1)
          }}
        >
          {error ? 'Retry' : 'Refresh registry and reset'}
        </button>
      </div>
      {error ? (
        <p role="alert">Agent registry unavailable.</p>
      ) : agents ? (
        <Planner agents={agents} />
      ) : (
        <p>Loading registry…</p>
      )}
    </div>
  )
}

export default function AgentPools() {
  const { user } = useAuth()
  return user?.role === 'admin' ? <Page /> : <p role="alert">Administrator access required.</p>
}
