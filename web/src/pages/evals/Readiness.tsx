// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useState } from 'react'
import { Link } from 'react-router'
import type { EvalSet, EvalRun } from '../../api/agentGateway'
import { labels, readiness } from '../../lib/evalReadiness'

function download(report: ReturnType<typeof readiness>['report']) {
  const link = document.createElement('a')
  link.href = URL.createObjectURL(new Blob([JSON.stringify(report,null,2)],{type:'application/json'}))
  link.download = 'eval-readiness.json'
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href),2000)
}

export default function Readiness({set,runs}: {set:EvalSet; runs:EvalRun[]}) {
  const scoped = runs.filter(r => r.eval_id === set.id && r.agent === set.agent)
  const versions = [...new Set(scoped.sort((a,b) =>
    (Date.parse(b.started_at)||0)-(Date.parse(a.started_at)||0)).map(r => r.agent_version))]
  const [version,select] = useState(versions[0] ?? '')
  const [required,resize] = useState(3)
  const [mode,filter] = useState('all')
  const [query,search] = useState('')
  const {report,rows,window} = readiness(scoped,set.cases,version,required)
  const shown = rows.filter(({name,stats}) => name.toLowerCase().includes(query.trim().toLowerCase()) &&
    (mode === 'all' || (mode === 'mixed' && stats.mixed) || (mode === 'blocked' && stats.streak < required) ||
      (mode === 'gaps' && stats.gaps > 0)))
  return <section className="eval-compare eval-readiness" aria-label="Readiness review">
    <h3>Repeated eval results</h3>
    <p>Every current case must pass with matching checks in each of the latest selected runs.
      This preview uses visible history only. It cannot verify historical inputs or promote an agent.</p>
    <div className="ec-grid">
      <label>Review version<select className="sn-input" value={version} onChange={e => select(e.target.value)}>
        {!versions.includes(version) && <option value={version}>Version unavailable</option>}
        {versions.map(v => <option key={v} value={v}>{v || 'Unknown version'}</option>)}
      </select></label>
      <label>Required runs<select className="sn-input" value={required} onChange={e => resize(Number(e.target.value))}>
        {[2,3,5,10,20].map(n => <option key={n}>{n}</option>)}
      </select></label>
    </div>
    <div className="ec-summary" role="status">
      <strong>{report.ready ? 'Criteria met' : 'Review needed'} · {report.observed} of {required} runs available</strong>
      <p>{rows.filter(r => r.stats.mixed).length} cases with both passes and failures.
        {' '}{rows.filter(r => r.stats.gaps).length} with gaps or execution errors.</p>
      {!version && <p>Version identity unavailable.</p>}
      {!rows.length && <p>No cases configured.</p>}
      {report.duplicateCases && <p>Current case names are ambiguous.</p>}
      {!!report.extra && <p>{report.extra} runs contain cases outside the current set.</p>}
      {!!report.invalidDates && <p>{report.invalidDates} runs cannot be ordered by date.</p>}
      {!!report.duplicateRuns && <p>{report.duplicateRuns} duplicate run IDs in history.</p>}
    </div>
    <div className="ec-grid">
      <label>Case name<input className="sn-input" value={query} onChange={e => search(e.target.value)} /></label>
      <label>Review filter<select className="sn-input" value={mode} onChange={e => filter(e.target.value)}>
        <option value="all">All cases</option><option value="blocked">Below required streak</option>
        <option value="mixed">Mixed outcomes</option><option value="gaps">Gaps or errors</option>
      </select></label>
    </div>
    {!shown.length && <p>No cases match.</p>}
    {shown.map(({name,stats,lastProblem}) => <details key={stats.ordinal}>
      <summary>#{stats.ordinal} · {name} · {stats.streak} consecutive passes · {stats.failures} failures · {stats.gaps} gaps</summary>
      <ol>{stats.history.map((signal,i) => <li key={window[i].id}>
        {new Date(window[i].started_at).toLocaleString()} · {labels[signal]}
      </li>)}</ol>
      {lastProblem && <Link className="auth-link" to={'/app/runs/'+encodeURIComponent(lastProblem)}>Open latest issue</Link>}
    </details>)}
    <button type="button" className="zf-btn zf-btn-sm" onClick={() => download(report)}>Download readiness JSON</button>
    <small>Includes all cases by number, newest results first. Filters only affect the display.</small>
  </section>
}
