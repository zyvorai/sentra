// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useState, useEffect, useMemo } from 'react'
import { Link } from 'react-router'
import { useAuth } from '../contexts/AuthContext'
import { listFeedback, type FeedbackVote } from '../api/agentGateway'
import { apiGet } from '../api/client'
import type { SessionView } from '../api/agents'
import { assess, cohort, initialPolicy, reviewQueue, samples, type Policy } from '../lib/rolloutReview'
import './rolloutReview.css'

type Data = { sessions: SessionView[]; votes: FeedbackVote[]; now: number }
function pct(n: number | null) {
  return n === null ? 'Unavailable' : (100 * n).toFixed(1) + '%'
}
function change(n: number | null) {
  return n === null ? 'Unavailable' : (n > 0 ? '+' : '') + n.toFixed(1) + ' pp'
}

function Card({ title, stats: s }: { title: string; stats: ReturnType<typeof cohort> }) {
  return (
    <section className="glass-panel ro-card">
      <h2>{title}</h2>
      <p>
        Completion · {pct(s.completion)} ({s.completed}/{s.runs})
      </p>
      <p>
        {s.failed} failed · {s.expired} expired
      </p>
      <p>
        Feedback coverage · {pct(s.coverage)} ({s.rated}/{s.completed})
      </p>
      <meter aria-label={title + ' coverage'} max={1} value={s.coverage ?? 0} />
      <p>
        {s.positive} positive only · {s.negative} negative only · {s.mixed} mixed · {s.unrated} unrated
      </p>
      <strong>
        Any downvote · {pct(s.issueRate)} ({s.issues}/{s.rated})
      </strong>
      {s.interval && (
        <p>
          95% Wilson interval · {pct(s.interval.low)} to {pct(s.interval.high)}
        </p>
      )}
      {!!s.completed && (
        <p>
          Including unrated runs · {pct(s.best)} to {pct(s.worst)} possible
        </p>
      )}
    </section>
  )
}

function download(report: unknown) {
  const link = document.createElement('a')
  link.href = URL.createObjectURL(
    new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' }),
  )
  link.download = 'rollout-review.json'
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 1000)
}
const labels = {
  minimum: 'Minimum rated completions',
  coverage: 'Minimum coverage (%)',
  increase: 'Allowed downvote increase (pp)',
  drop: 'Allowed completion drop (pp)',
}
function Workspace({ sessions, votes, now }: Data) {
  const agents = useMemo(
    () => [...new Set(sessions.map((s) => s.agent).filter(Boolean))].sort(),
    [sessions],
  )
  const [agent, choose] = useState(agents[0] ?? '')
  const [days, windowDays] = useState(30)
  const [roots, rootOnly] = useState(true)
  const [base, setBase] = useState('')
  const [next, setNext] = useState('')
  const [policy, edit] = useState(initialPolicy)
  const [queue, filter] = useState('issues')
  const [limit, show] = useState(10)
  function reset() {
    setBase('')
    setNext('')
    show(10)
  }
  const { rows, invalid, excluded } = useMemo(
    () => samples(sessions, votes, agent, days, now, roots),
    [sessions, votes, agent, days, now, roots],
  )
  const versions = [...new Set(rows.map((r) => r.version))]
  const baseline = cohort(rows, base)
  const candidate = cohort(rows, next)
  const result = assess(baseline, candidate, policy)
  const cases = reviewQueue(rows, next, queue)
  return (
    <>
      <section className="glass-panel ro-card">
        <h2>Compare two versions</h2>
        <div className="ro-fields">
          <label>
            Agent
            <select
              className="sn-input"
              value={agent}
              onChange={(e) => {
                choose(e.target.value)
                reset()
              }}
            >
              {agents.map((a) => (
                <option key={a}>{a}</option>
              ))}
            </select>
          </label>
          <label>
            Run start window
            <select
              className="sn-input"
              value={days}
              onChange={(e) => {
                windowDays(Number(e.target.value))
                reset()
              }}
            >
              {[1, 7, 30, 90, 365].map((d) => (
                <option key={d} value={d}>
                  {d === 1 ? 'Past 24 hours' : 'Past ' + d + ' days'}
                </option>
              ))}
            </select>
          </label>
          <label>
            Baseline
            <select className="sn-input" value={base} onChange={(e) => setBase(e.target.value)}>
              <option value="">Choose version</option>
              {versions.map((v) => (
                <option key={v} disabled={v === next}>
                  {v}
                </option>
              ))}
            </select>
          </label>
          <label>
            Candidate
            <select
              className="sn-input"
              value={next}
              onChange={(e) => {
                setNext(e.target.value)
                show(10)
              }}
            >
              <option value="">Choose version</option>
              {versions.map((v) => (
                <option key={v} disabled={v === base}>
                  {v}
                </option>
              ))}
            </select>
          </label>
        </div>
        <label>
          <input
            type="checkbox"
            checked={roots}
            onChange={(e) => {
              rootOnly(e.target.checked)
              reset()
            }}
          />{' '}
          Exclude child runs
        </label>
        <p>
          Snapshot {new Date(now).toLocaleString()} · {rows.length} eligible runs across{' '}
          {versions.length} versions · {excluded} missing a version or outside completed, failed and
          expired states · {invalid} invalid or future starts.
        </p>
        {versions.length < 2 && (
          <p>Choose another agent or widen the window to find two eligible versions.</p>
        )}
      </section>
      {base && next && base !== next && (
        <>
          <button
            className="zf-btn"
            onClick={() => {
              setNext(base)
              setBase(next)
              show(10)
            }}
          >
            Swap versions
          </button>
          <div className="ro-fields">
            <Card title={'Baseline · ' + base} stats={baseline} />
            <Card title={'Candidate · ' + next} stats={candidate} />
          </div>
          <section className="glass-panel ro-card">
            <h2>Review thresholds</h2>
            <p>
              Changes are candidate minus baseline in percentage points (pp). These settings apply only
              to this review.
            </p>
            <div className="ro-fields">
              {(Object.keys(labels) as (keyof Policy)[]).map((k) => (
                <label key={k}>
                  {labels[k]}
                  <input
                    className="sn-input"
                    inputMode="numeric"
                    value={policy[k]}
                    onChange={(e) => edit({ ...policy, [k]: e.target.value })}
                  />
                </label>
              ))}
            </div>
            <button className="zf-btn" onClick={() => edit(initialPolicy)}>
              Restore defaults
            </button>
            {result ? (
              <>
                <h2 role="status">{result.state}</h2>
                <p>
                  Completion {change(result.completionChange)} · Any downvote{' '}
                  {change(result.issueChange)}
                </p>
                {[...result.gaps, ...result.warnings].map((reason) => (
                  <p key={reason}>{reason}</p>
                ))}
                <button
                  className="zf-btn"
                  onClick={() =>
                    download({
                      snapshot: new Date(now).toISOString(),
                      days,
                      roots,
                      baseline,
                      candidate,
                      policy,
                      result,
                    })
                  }
                >
                  Export anonymous summary
                </button>
              </>
            ) : (
              <p role="alert">
                Enter whole numbers. Use 1–999999 for the sample and 0–100 for percentages and point
                limits.
              </p>
            )}
            <details>
              <summary>How to interpret these figures</summary>
              <p>
                Each completed run counts once. Any current downvote counts as an issue even if other
                reviewers voted up. Feedback coverage measures rated completions. Wilson intervals
                describe sampling uncertainty among rated completions only. They cannot correct for who
                chooses to respond.
              </p>
              <p>
                The possible range treats every unrated completion first as positive and then as
                negative. Different workloads or rollout dates can also affect comparisons. This review
                never deploys a version.
              </p>
            </details>
          </section>
          <section className="glass-panel ro-card">
            <h2>Candidate investigation · {cases.length}</h2>
            <select
              aria-label="Investigation queue"
              className="sn-input"
              value={queue}
              onChange={(e) => {
                filter(e.target.value)
                show(10)
              }}
            >
              <option value="issues">Completed with downvotes</option>
              <option value="mixed">Disputed completions</option>
              <option value="unrated">Unrated completions</option>
              <option value="failures">Failures and expirations</option>
              <option value="corrected">Suggested corrections</option>
            </select>
            {cases.slice(0, limit).map((r) => (
              <Link className="auth-link" key={r.id} to={'/app/runs/' + encodeURIComponent(r.id)}>
                {r.outcome} · {new Date(r.at).toLocaleString()} · {r.id}
              </Link>
            ))}
            {cases.length > limit && (
              <button className="zf-btn" onClick={() => show(limit + 10)}>
                Show more
              </button>
            )}
          </section>
        </>
      )}
    </>
  )
}

function Load() {
  const [data, save] = useState<Data | null>(null)
  const [failed, fail] = useState(false)
  const [revision, refresh] = useState(0)
  useEffect(() => {
    const c = new AbortController()
    Promise.all([apiGet<{ items: SessionView[] }>('/api/sessions', c.signal), listFeedback(c.signal)])
      .then(([runs, feedback]) => {
        if (!c.signal.aborted) save({ sessions: runs.items, votes: feedback.items, now: Date.now() })
      })
      .catch(() => {
        if (!c.signal.aborted) fail(true)
      })
    return () => c.abort()
  }, [revision])
  return (
    <div className="ro-page">
      <h1 className="sn-page-title">Agent rollout review</h1>
      <Link className="auth-link" to="/app/runs/replays">Replay history</Link>
      <Link className="auth-link" to="/app/runs/feedback">
        Run feedback
      </Link>
      <button
        className="zf-btn"
        disabled={!data && !failed}
        onClick={() => {
          save(null)
          fail(false)
          refresh(revision + 1)
        }}
      >
        {failed ? 'Retry' : 'Refresh and reset'}
      </button>
      {failed ? (
        <p role="alert">Unable to load both sessions and feedback. Retry to compare.</p>
      ) : data ? (
        <Workspace {...data} />
      ) : (
        <p>Loading runs and feedback…</p>
      )}
    </div>
  )
}

export default function RolloutReview() {
  const { user } = useAuth()
  return user?.role === 'admin' ? <Load /> : <p role="alert">Administrator access required.</p>
}
