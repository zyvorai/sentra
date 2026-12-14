// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useState, useEffect, useMemo } from 'react'
import { Link } from 'react-router'
import { useAuth } from '../contexts/AuthContext'
import { listFeedback, type FeedbackVote } from '../api/agentGateway'
import {
  reviews,
  breakdown,
  defaults,
  report,
  totals,
  type Review,
  type Filters,
} from '../lib/feedbackReview'
import './feedbackReview.css'

function download(rows: Review[], now: number) {
  const link = document.createElement('a')
  link.href = URL.createObjectURL(
    new Blob([JSON.stringify(report(rows, now), null, 2)], { type: 'application/json' }),
  )
  link.download = 'feedback-summary.json'
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 1000)
}

function Workspace({ items, now }: { items: FeedbackVote[]; now: number }) {
  const [filters, set] = useState(defaults)
  const [limit, show] = useState(15)
  const [picked, pick] = useState<string[]>([])
  function update(change: Partial<Filters>) {
    set({ ...filters, ...change })
    show(15)
    pick([])
  }
  const rows = useMemo(() => reviews(items, filters, now), [items, filters, now])
  const summary = totals(rows)
  const groups = breakdown(rows)
  const agents = [...new Set(items.map((v) => v.agent))].sort()
  const versions = [
    ...new Set(
      items.filter((v) => !filters.agent || v.agent === filters.agent).map((v) => v.agent_version),
    ),
  ].sort()
  return (
    <>
      <section className="glass-panel fr-panel">
        <h2>Find rated runs</h2>
        <div className="fr-controls">
          <select
            aria-label="Agent"
            className="sn-input"
            value={filters.agent}
            onChange={(e) => update({ agent: e.target.value, version: '' })}
          >
            <option value="">All agents</option>
            {agents.map((a) => (
              <option key={a}>{a}</option>
            ))}
          </select>
          <select
            aria-label="Version"
            className="sn-input"
            value={filters.version}
            onChange={(e) => update({ version: e.target.value })}
          >
            <option value="">All versions</option>
            {versions.filter(Boolean).map((a) => (
              <option key={a}>{a}</option>
            ))}
          </select>
          <select
            className="sn-input"
            aria-label="Vote age"
            value={filters.days}
            onChange={(e) => update({ days: e.target.value })}
          >
            <option value="">All dates</option>
            {[1, 7, 30, 90].map((d) => (
              <option key={d} value={d}>
                Past {d * 24 === 24 ? '24 hours' : d + ' days'}
              </option>
            ))}
          </select>
          <select
            className="sn-input"
            aria-label="Review queue"
            value={filters.queue}
            onChange={(e) => update({ queue: e.target.value })}
          >
            <option value="">All rated runs</option>
            <option value="mixed">Disputed ratings</option>
            <option value="negative">Any downvote</option>
            <option value="corrected">Has correction</option>
            <option value="missing">Downvoted without correction</option>
          </select>
          <input
            className="sn-input"
            type="search"
            aria-label="Search feedback"
            placeholder="Run ID, note or correction"
            value={filters.query}
            onChange={(e) => update({ query: e.target.value })}
          />
          <button className="zf-btn" onClick={() => update(defaults)}>
            Reset filters
          </button>
        </div>
        <p role="status">
          {summary.runs} rated runs · {summary.up} up · {summary.down} down · {summary.disputed} disputed
          · {summary.corrected} with corrections
        </p>
        <p>
          Vote dates are relative to {new Date(now).toLocaleString()}. Search includes every vote on a
          matching run within that window.
        </p>
      </section>
      {rows.length === 0 ? (
        <p>{items.length ? 'No runs match these filters.' : 'No ratings yet.'}</p>
      ) : (
        <>
          <section className="glass-panel fr-panel">
            <h2>Ratings by agent version</h2>
            <p>
              Positive share counts votes. Each reviewer has one current vote per run. Unrated runs are
              excluded.
            </p>
            <div className="fr-groups">
              {groups.map((g, i) => (
                <button
                  key={g.key}
                  onClick={() => update({ agent: g.agent, version: g.version })}
                  disabled={!g.version || !g.agent}
                >
                  <strong>
                    #{i + 1} · {g.agent} · {g.version || 'Unknown version'}
                  </strong>
                  <span>
                    {g.positivePercent}% positive · {g.up} up / {g.down} down
                  </span>
                  <meter aria-label="Positive votes" value={g.up} max={g.up + g.down} />
                  <span>
                    {g.runs} runs · {g.disputed} disputed · {g.corrected} corrected
                  </span>
                </button>
              ))}
            </div>
            <div className="fr-controls">
              <button className="zf-btn" onClick={() => download(rows, now)}>
                Export summary
              </button>
              <small>JSON contains counts, snapshot time and group numbers for this view.</small>
            </div>
          </section>
          <div className="fr-controls">
            <h2>Review queue</h2>
            {picked.length === 2 ? (
              <Link
                className="auth-link"
                to={'/app/runs/compare?' + new URLSearchParams({ a: picked[0], b: picked[1] })}
              >
                Compare runs
              </Link>
            ) : (
              <span>Pick two runs to compare ({picked.length}/2)</span>
            )}
            {!!picked.length && (
              <button className="zf-btn" onClick={() => pick([])}>
                Clear selection
              </button>
            )}
          </div>
          {rows.slice(0, limit).map((r) => (
            <article key={r.id} className="glass-panel fr-panel">
              <h2>
                <label>
                  <input
                    type="checkbox"
                    checked={picked.includes(r.id)}
                    disabled={picked.length === 2 && !picked.includes(r.id)}
                    onChange={() =>
                      pick((prev) =>
                        prev.includes(r.id) ? prev.filter((id) => id !== r.id) : [...prev, r.id],
                      )
                    }
                  />{' '}
                  {r.agent} · {r.version} · {r.id}
                </label>
              </h2>
              <p>
                {r.up} up · {r.down} down {r.mixed ? '· Disputed' : ''} · {r.corrections} corrections
              </p>
              <details>
                <summary>Review votes and corrections</summary>
                {r.votes.map((v) => (
                  <div className="fr-vote" key={v.id}>
                    <strong>
                      {v.rating === 'up' ? 'Upvote' : 'Downvote'} · {v.at}
                    </strong>
                    {v.note && <p>{v.note}</p>}
                    {v.correction && (
                      <p>
                        <b>Suggested answer</b> · {v.correction}
                      </p>
                    )}
                  </div>
                ))}
              </details>
              <Link className="auth-link" to={'/app/runs/' + encodeURIComponent(r.id)}>
                Open run and review for evaluation
              </Link>
            </article>
          ))}
          {rows.length > limit && (
            <button className="zf-btn" onClick={() => show(limit + 15)}>
              Show more runs
            </button>
          )}
        </>
      )}
    </>
  )
}

function Inbox() {
  const [attempt, reload] = useState(0)
  const [data, save] = useState<{ items: FeedbackVote[]; now: number } | null>(null)
  const [failed, fail] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    listFeedback(controller.signal)
      .then(({ items }) => {
        if (!controller.signal.aborted) save({ items, now: Date.now() })
      })
      .catch(() => {
        if (!controller.signal.aborted) fail(true)
      })
    return () => controller.abort()
  }, [attempt])
  return (
    <div className="fr-page">
      <header className="fr-controls">
        <h1 className="sn-page-title">Run feedback</h1>
        <Link className="auth-link" to="/app/runs/rollout">Review rollout</Link>
        <Link className="auth-link" to="/app/runs">
          All runs
        </Link>
        <button
          className="zf-btn"
          disabled={!data && !failed}
          onClick={() => {
            save(null)
            fail(false)
            reload(attempt + 1)
          }}
        >
          {failed ? 'Retry' : 'Refresh and reset'}
        </button>
      </header>
      {failed ? (
        <p role="alert">Feedback unavailable. Check administrator access and retry.</p>
      ) : data ? (
        <Workspace {...data} />
      ) : (
        <p role="status">Loading feedback…</p>
      )}
    </div>
  )
}

export default function FeedbackReview() {
  const { user } = useAuth()
  return user?.role === 'admin' ? <Inbox /> : <p role="alert">Administrator access required.</p>
}
