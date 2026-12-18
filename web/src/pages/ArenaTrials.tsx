// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useState } from 'react'
import { Link } from 'react-router'
import { getSessionReport, listSessions, type AgentRecord, type SessionView } from '../api/agents'
import { cases, compareTrials, deploymentStats, humanReview, trialRuns, type Trial, type Verdict } from '../lib/arenaTrials'
import { finished } from '../lib/operationsLab'

type Comparison = ReturnType<typeof compareTrials>

function EvidenceDiff({ result, trial }: { result: Comparison; trial: Trial }) {
  const [votes, vote] = useState<Record<string, Verdict[]>>({})
  function ballot(id: string) { return humanReview(trial, votes[id] ?? []) }
  const { summary, rows } = result
  const [changesOnly, filter] = useState(false)
  const visible = rows.filter(row => !changesOnly || row.change !== 'Unchanged')
  const download = { ...summary, human_review: {
    baseline: ballot(summary.baseline.id), candidate: ballot(summary.candidate.id),
  } }
  return <article aria-label="Comparison results">
    <h3>{summary.coverage} · {summary.regressed} regressed · {summary.recovered} recovered</h3>
    <p>{summary.added} added · {summary.removed} removed. Check identity uses the source and label.
      Completion and host checks alone cannot establish answer quality.</p>
    <div className="lab-grid">{[summary.baseline, summary.candidate].map((side, i) =>
      <div key={side.id}>
        <Link target="_blank" rel="noopener noreferrer" to={'/app/runs/' + encodeURIComponent(side.id)}>{i ? 'Candidate' : 'Baseline'} · {side.agent} · {side.version}</Link>
        <p>{side.status} · {side.passed} passed · {side.failed} failed · {side.gaps} open items</p>
      </div>)}</div>
    <label><input type="checkbox" checked={changesOnly} onChange={e => filter(e.target.checked)}/> Changes only</label>
    <ul className="lab-list">{visible.map(row => <li key={row.key}>
      <strong>{row.change}</strong> · {row.source} / {row.label} · {row.before ?? 'absent'} → {row.after ?? 'absent'}
    </li>)}</ul>
    {!visible.length && <p>No matching checks.</p>}
    <h3>Human review</h3>
    <p>Read each linked run before scoring. Ratings stay in this view until you download them.
      Changing the comparison or refreshing clears them.</p>
    <div className="lab-grid">{[summary.baseline, summary.candidate].map((side, index) => {
      const review = ballot(side.id)
      return <fieldset key={side.id}>
        <legend>{index ? 'Candidate' : 'Baseline'} · {side.agent} · {review.outcome}</legend>
        {review.items.map(({ criterion, verdict }, i) => <label key={criterion}>{criterion}
          <select value={verdict} onChange={e => {
            const next = review.items.map(item => item.verdict)
            next[i] = e.target.value as Verdict
            vote({ ...votes, [side.id]: next })
          }}>
            <option value="unreviewed">Unreviewed</option><option value="met">Met</option>
            <option value="missed">Missed</option>
          </select></label>)}
        <p>{review.met} met · {review.pending} unreviewed</p>
      </fieldset>
    })}</div>
    <a href={'data:application/json;charset=utf-8,' + encodeURIComponent(JSON.stringify(download, null, 2))}
      download={'arena-' + summary.benchmark + '.json'}>Download summary JSON</a>
    <p>Includes agent names, versions, session IDs, timing, counts and human ratings. Excludes prompts, check labels and logs.</p>
  </article>
}

function Compare({ runs, trial }: { runs: SessionView[]; trial: Trial }) {
  const complete = runs.filter(r => finished(r.status))
  const [baseline, setBaseline] = useState(complete[1]?.id ?? '')
  const [candidate, setCandidate] = useState(complete[0]?.id ?? '')
  const [result, display] = useState<Comparison>()
  const [error, warn] = useState('')
  const [busy, lock] = useState(false)
  const first = complete.find(r => r.id === baseline)
  const second = complete.find(r => r.id === candidate)
  async function compare() {
    if (!first || !second || busy || first.id === second.id) return
    lock(true)
    display(undefined)
    warn('')
    try {
      const [a, b] = await Promise.all([getSessionReport(first.id), getSessionReport(second.id)])
      display(compareTrials(trial, first, second, a, b))
    } catch {
      warn('Cannot compare these reports. Check availability, run identity and duplicate or incomplete checks.')
    } finally { lock(false) }
  }
  if (complete.length < 2) return <p>Two finished cold runs of this case are required for a comparison.</p>
  const options = complete.map(r => <option key={r.id} value={r.id}>
    {r.agent} · {r.agent_version} · {r.status} · {new Date(r.created_at).toLocaleString()} · {r.id.slice(0, 8)}
  </option>)
  return <>
    <div className="lab-grid">
      <label>Baseline<select disabled={busy} value={baseline} onChange={e => {
        setBaseline(e.target.value); display(undefined); warn('')
      }}>{options}</select></label>
      <label>Candidate<select disabled={busy} value={candidate} onChange={e => {
        setCandidate(e.target.value); display(undefined); warn('')
      }}>{options}</select></label>
    </div>
    <button disabled={busy || !first || !second || baseline === candidate} onClick={compare}>
      {busy ? 'Reading reports…' : 'Compare host checks'}</button>
    {error && <p role="alert">{error}</p>}
    {result && <EvidenceDiff result={result} trial={trial}/>}
  </>
}

type Props = {
  team: AgentRecord[]
  history: SessionView[]
  update: (runs: SessionView[]) => void
  review: (trial: Trial) => void
  disabled: boolean
}

export default function ArenaTrials({ team, history, update, review, disabled }: Props) {
  const [trial, select] = useState(cases[0])
  const [reading, lock] = useState(false)
  const [error, warn] = useState(false)
  const [revision, reset] = useState(0)
  const runs = trialRuns(history, trial)
  const stats = deploymentStats(runs)
  async function refresh() {
    lock(true)
    warn(false)
    try {
      const response = await listSessions()
      update(response.items.filter(s => s.request_id?.startsWith('lab:')))
      reset(value => value + 1)
    } catch { warn(true) }
    finally { lock(false) }
  }
  return <section aria-label="Arena benchmarks">
    <h2>Arena benchmarks</h2>
    <p>Repeat a fixed synthetic task with the agents selected above. This replaces the objective, VM context and specialist roles for this launch only.</p>
    <label>Benchmark case<select disabled={disabled} value={trial.id}
      onChange={e => select(cases.find(c => c.id === e.target.value) ?? cases[0])}>
      {cases.map(c => <option value={c.id} key={c.id}>{c.name} · {c.id}</option>)}
    </select></label>
    <p>{trial.objective}</p>
    <details><summary>Review criteria</summary>{trial.rubric.map(c => <p key={c}>{c}</p>)}</details>
    <ul>{trial.facts.map(fact => <li key={fact}>• {fact}</li>)}</ul>
    <div className="lab-actions">
      <button disabled={!team.length || disabled} onClick={() => review(trial)}>Review benchmark launch</button>
      <button disabled={reading} onClick={refresh}>{reading ? 'Loading…' : 'Refresh trial history'}</button>
    </div>
    {error && <p role="alert">Refresh failed. Displaying the previous history.</p>}
    <p>{runs.length} matching runs in visible history. Refresh after runs finish. Startup uses available samples only.</p>
    <div className="lab-grid">{stats.map(s => <article key={s.key}>
      <h3>{s.agent} · {s.version}</h3>
      <p>{s.completed} completed of {s.terminal} finished · {s.active} active</p>
      <p>Median startup · {s.median === null ? 'Unavailable' : s.median + ' ms'} · {s.samples} samples</p>
    </article>)}</div>
    <Compare key={trial.id + revision} runs={runs} trial={trial}/>
  </section>
}
