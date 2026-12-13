// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useMemo, useState } from 'react'
import { Link } from 'react-router'
import type { EvalCaseResult, EvalRun } from '../../api/agentGateway'
import { compareRuns, defaultPair, outcomes, reportFor, type Comparison } from '../../lib/evalComparison'
import { checkLabel } from '../../lib/evals'
import '../../styles/evalComparison.css'

const usd = (n: number | null) => n === null ? 'Unavailable' : new Intl.NumberFormat('en-US', {
  style: 'currency', currency: 'USD', maximumFractionDigits: 6,
}).format(n)
const label = (run: EvalRun) => [new Date(run.started_at).toLocaleString(), run.agent_version.slice(0, 12), run.id.slice(0, 8)].join(' · ')

function Side({ result, title }: { result?: EvalCaseResult | null; title: string }) {
  if (!result) return <p>{title} · {result === null ? 'Duplicate name' : 'Absent'}</p>
  return <section>
    <strong>{title} · {result.error ? 'Error' : result.passed ? 'Passed' : 'Failed'}</strong>
    {result.session_id && <Link className="auth-link" to={'/app/runs/' + encodeURIComponent(result.session_id)}> Open run</Link>}
    {result.error ? <p>{result.error}</p> : <p>{usd(Number.isFinite(result.cost) && result.cost >= 0 ? result.cost : null)}</p>}
    {result.checks.map(({ check, passed, detail }, i) => <p key={i}>
      {passed ? 'Pass' : 'Fail'} · {checkLabel(check)}{!passed && detail ? ' — ' + detail : ''}
    </p>)}
  </section>
}

function save(comparison: Comparison) {
  const json = JSON.stringify(reportFor(comparison), null, 2)
  const link = document.createElement('a')
  link.href = URL.createObjectURL(new Blob([json], { type: 'application/json' }))
  link.download = 'eval-comparison.json'
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 2000)
}

function Results({ data }: { data: Comparison }) {
  const [filter, select] = useState('All')
  const [query, search] = useState('')
  const [cost, sort] = useState(false)
  const counts = (kind: string) => data.rows.filter(r => r.outcome === kind).length
  const visible = data.rows.filter(r => r.name.toLowerCase().includes(query.trim().toLowerCase())
    && (filter === 'All' || filter === r.outcome || (filter === 'Mixed' && r.mixed)))
  if (cost) visible.sort((a,b) => (b.delta ?? -Infinity) - (a.delta ?? -Infinity))
  return <>
    <div className="ec-grid">
      {([data.baseline, data.candidate]).map((s, i) => <section key={s.id}>
        <strong>{i ? 'Candidate' : 'Baseline'} · {s.passed}/{s.total} passed</strong>
        <p>{s.errors} execution errors · {usd(s.costUsd)}</p>
        <p>{s.durationMs === null ? 'Duration unavailable' : (s.durationMs / 1000).toFixed(1) + ' seconds'}</p>
        <small>Version {s.version} · Run {s.id}</small>
      </section>)}
    </div>
    <div className="ec-summary">
      <strong>{counts('Regressed')} regressed · {counts('Recovered')} recovered · {data.matched} comparable</strong>
      <p>Pass rate change {data.points === null ? 'unavailable' : data.points.toFixed(1) + ' percentage points'}
        {' · '}Cost change {usd(data.costDelta)}</p>
      <p>Changes use matching names and recorded checks. Inputs are unavailable for verification.
        Execution errors, changed or missing checks and unmatched cases are excluded.</p>
    </div>
    <div className="ec-grid">
      <input type="search" className="sn-input" aria-label="Search compared cases" placeholder="Search cases"
        value={query} onChange={e => search(e.target.value)} />
      <select className="sn-input" aria-label="Filter comparison" value={filter} onChange={e => select(e.target.value)}>
        <option>All</option>
        <option value="Mixed">Mixed history ({data.rows.filter(r => r.mixed).length})</option>
        {outcomes.map(kind => <option value={kind} key={kind}>{kind} ({counts(kind)})</option>)}
      </select>
    </div>
    <label><input type="checkbox" checked={cost} onChange={e => sort(e.target.checked)} /> Largest cost increases first</label>
    <p>History shows matching checks in up to ten complete runs of the candidate version, newest first.
      Mixed outcomes warrant review. Execution errors are skipped.</p>
    <p aria-live="polite">{visible.length} of {data.rows.length} cases</p>
    {visible.map(r => <details key={r.name}>
      <summary><strong>{r.name}</strong> · {r.outcome}{r.mixed && ' · Mixed history'}
        {r.delta !== null && ' · Cost change ' + usd(r.delta)}</summary>
      {r.samples.length > 0 && <p>History · {r.samples.map(p => p ? 'Pass' : 'Fail').join(' · ')}</p>}
      <div className="ec-grid">
        <Side title="Baseline" result={r.before} />
        <Side title="Candidate" result={r.after} />
      </div>
    </details>)}
    <div>
      <button type="button" className="zf-btn zf-btn-sm" onClick={() => save(data)}>Download full comparison</button>
      <p>JSON includes all case names and run identifiers, even when filtered. Check text and error details are omitted.</p>
    </div>
  </>
}

// Take a snapshot on opening so polling cannot change either selection
// or the exported report while the operator is reviewing results.
export default function CompareRuns({ runs }: { runs: EvalRun[] }) {
  const [snapshot] = useState(runs)
  const [pair, setPair] = useState(() => defaultPair(snapshot))
  const data = useMemo(() => pair && compareRuns(snapshot, pair.baseline, pair.candidate), [snapshot, pair])
  if (!pair || !data) return null
  return <section className="eval-compare" aria-label="Compare eval runs">
    <h3 className="sn-section">Compare completed runs</h3>
    <p>{snapshot.length} complete runs when opened. Reopen to include newer results.</p>
    <div className="ec-grid">
      {(['baseline', 'candidate'] as const).map(side => <label key={side}>
        {side === 'baseline' ? 'Baseline run' : 'Candidate run'}
        <select className="sn-input" value={pair[side].id} onChange={e => {
          const selected = snapshot.find(r => r.id === e.target.value)
          if (selected) setPair({ ...pair, [side]: selected })
        }}>
          {snapshot.map(r => <option key={r.id} value={r.id}
            disabled={r.id === pair[side === 'baseline' ? 'candidate' : 'baseline'].id}>{label(r)}</option>)}
        </select>
      </label>)}
    </div>
    <button type="button" className="zf-btn zf-btn-sm" onClick={() => setPair({ candidate: pair.baseline, baseline: pair.candidate })}>
      Swap runs
    </button>
    <Results key={JSON.stringify([pair.baseline.id, pair.candidate.id])} data={data} />
  </section>
}
