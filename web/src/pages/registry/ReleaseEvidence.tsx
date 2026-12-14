// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useState } from 'react'
import { Link } from 'react-router'
import { duration } from '../../lib/agentInsights'
import type { Snapshot } from '../../lib/releaseReview'

const compare = (a:string,b:string) => '/app/runs/compare?' + new URLSearchParams({a,b})
const percent = (n:number | null) => n === null ? '—' : (100*n).toFixed(1)+'%'

function rollbackLabel(field:string) {
  const reverse:Record<string,string> = {
    'Skill added':'Skill removed','Skill removed':'Skill added',
    'Added request rule':'Removed request rule','Removed request rule':'Added request rule',
  }
  return reverse[field] ?? field.replaceAll('_',' ')
}

export function ManifestPanel({changes}:Pick<Snapshot,'changes'>) {
  const [area,setArea] = useState('')
  const [query,search] = useState('')
  const [reverse,swap] = useState(false)
  const term = query.trim().toLowerCase()
  const shown = changes.filter(c => (!area || c.area === area) &&
    [reverse ? rollbackLabel(c.field) : c.field.replaceAll('_',' '),c.before,c.after].some(value => value.toLowerCase().includes(term)))
  return <section className="glass-panel rr-panel">
    <h2>Configuration changes · {changes.length}</h2>
    <p>The deployment digest covers both code and the manifest. Default means a field was omitted.
      Host and credential lists compare membership only. Request rules compare as sets and can include additional hidden conditions.</p>
    <div className="rr-options">
      <label>Search configuration<input className="sn-input" type="search" value={query} onChange={e=>search(e.target.value)}/></label>
      <button className="zf-btn" aria-pressed={reverse} onClick={()=>swap(!reverse)}>{reverse?'Show promotion':'Show rollback'}</button>
    </div>
    <p role="status">{reverse?'Rollback · candidate to live':'Promotion · live to candidate'} · {shown.length} {shown.length === 1 ? 'change' : 'changes'} shown</p>
    <label>Category<select className="sn-input" value={area} onChange={e => setArea(e.target.value)}>
      <option value="">All changes</option>
      {[...new Set(changes.map(c => c.area))].map(k => <option key={k}>{k}</option>)}
    </select></label>
    {!shown.length && <p>No matching changes.</p>}
    {shown.map((c,i) => <div className="rr-row" key={i}>
      <strong>{c.area} · {reverse ? rollbackLabel(c.field) : c.field.replaceAll('_',' ')}</strong>
      <span>{reverse?'Candidate':'Live'} · {reverse?c.after:c.before}</span>
      <span>{reverse?'Live':'Candidate'} · {reverse?c.before:c.after}</span>
    </div>)}
  </section>
}

export function Performance({baseline,candidate}:Pick<Snapshot,'baseline'|'candidate'>) {
  return <section className="glass-panel rr-panel">
    <h2>Session performance</h2>
    <p>Visible session starts in this window, including tests if returned. Success excludes active and cancelled runs.
      Completed timings use the last update and include waits. Traffic may differ between versions.</p>
    {!baseline || !candidate ? <p>Sessions unavailable.</p> : <>
      <div className="rr-pair">
        {[baseline,candidate].map(({stats:s,failure},i) => <div key={i}>
          <h3>{i ? 'Candidate' : 'Live'} · {s.runs} runs</h3>
          <p>{percent(s.successRate)} success · {s.failed} failed or expired · {s.active} active</p>
          <p>p50 {duration(s.p50)} · p95 {duration(s.p95)} · {s.samples} timed</p>
          {failure && <Link className="auth-link" to={'/app/runs/'+encodeURIComponent(failure)}>Latest failure</Link>}
        </div>)}
      </div>
      {baseline.latest && candidate.latest && <Link className="auth-link" to={compare(baseline.latest,candidate.latest)}>
        Compare latest runs
      </Link>}
    </>}
  </section>
}

export function Suites({evals,required}:Pick<Snapshot,'evals'|'required'>) {
  const [issues,filter] = useState(false)
  const visible = evals?.filter(e => !issues || !e.ready || e.regressions.length || !e.matched || e.gaps)
  return <section className="glass-panel rr-panel">
    <h2>Eval suites</h2>
    <p>Streaks require all current cases to pass with matching checks for {required} candidate attempts.
      Deltas compare the latest complete run on each version. Historical inputs may differ.</p>
    <label><input type="checkbox" checked={issues} onChange={e => filter(e.target.checked)} /> Only suites needing review</label>
    {!evals ? <p>Eval evidence unavailable.</p> : !visible?.length ? <p>No matching suites.</p> :
      visible.map((e,i) => <div className="rr-item" key={i}>
        <strong>{e.name} · {e.ready ? 'Streak met' : 'Review needed'}{e.nightly && ' · Nightly'}</strong>
        <p>{e.observed} attempts in window · {e.mixed} mixed cases · {e.matched} comparable cases</p>
        <p>{e.points === null ? 'No comparable baseline' : e.points.toFixed(1)+' percentage points vs live'}
          {e.gaps !== null && ' · '+e.gaps+' unmatched or inconclusive'}</p>
        {!!e.regressions.length && <p>Regressed · {e.regressions.join(', ')}</p>}
      </div>)}
    <Link className="auth-link" to="/app/evals">Inspect evals</Link>
  </section>
}

export function Replays({replay}:Pick<Snapshot,'replay'>) {
  const [mode,select] = useState('')
  return <section className="glass-panel rr-panel">
    <h2>Latest replay against live</h2>
    {!replay ? <p>No dated replay available for this candidate.</p> : <>
      <p>{replay.complete ? 'Complete' : 'Partial or running'} · {replay.pairs.length} pairs against live · {replay.omitted} other baselines excluded</p>
      <p>{replay.regressed} regressions · {replay.errors} errors · {replay.changed} changed outputs</p>
      <label>Replay verdict<select className="sn-input" value={mode} onChange={e => select(e.target.value)}>
        <option value="">All outcomes</option>
        {[...new Set(replay.pairs.map(p => p.verdict))].map(v => <option key={v}>{v}</option>)}
      </select></label>
      {replay.pairs.map((p,i) => mode && mode !== p.verdict ? null :
        <div className="rr-row" key={i}>
          <strong>Pair {i+1} · {p.verdict}</strong>
          <span>{p.baseline_status} → {p.candidate_status ?? 'Unavailable'}</span>
          {p.candidate_session && p.baseline_session &&
            <Link className="auth-link" to={compare(p.baseline_session,p.candidate_session)}>Compare traces</Link>}
        </div>)}
    </>}
  </section>
}

export function Operations({schedules:s,paused}:Pick<Snapshot,'schedules'|'paused'>) {
  return <section className="glass-panel rr-panel">
    <h2>Scheduled work and pauses</h2>
    <strong>{paused === null ? 'Pause status unavailable' : paused ? 'Global or agent pause active' : 'No pause reported'}</strong>
    {!s ? <p>Schedule inventory unavailable.</p> : <>
      <p>{s.total} schedules · {s.disabled} disabled or stopped · {s.withinDay} with next start in 24 hours</p>
      <p>Next listed start · {s.next === null ? 'None upcoming' : new Date(s.next).toLocaleString()}</p>
      <p>{s.unknown} missing next start · {s.past} past timestamps. Each schedule counts once.
        Actual execution depends on runtime limits and pauses.</p>
    </>}
  </section>
}
