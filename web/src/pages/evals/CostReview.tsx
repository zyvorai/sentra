// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useMemo, useState } from 'react'
import type { EvalRun, EvalSet } from '../../api/agentGateway'
import { costReport, estimate, reasons, scenario } from '../../lib/evalCosts'

const money = (n:number) => '$' + (n/1e6).toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:6})

function download(report:ReturnType<typeof costReport>) {
  const link = document.createElement('a')
  link.href = URL.createObjectURL(new Blob([JSON.stringify(report,null,2)],{type:'application/json'}))
  link.download = 'eval-costs.json'
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href),2000)
}

export default function CostReview({set,runs}:{set:EvalSet; runs:EvalRun[]}) {
  const [count,repeat] = useState('30')
  const [budget,limit] = useState('100')
  const data = useMemo(() => {
    const plan = scenario(count,budget)
    return plan && {plan,rows:estimate(set,runs,plan)}
  },[set,runs,count,budget])
  return <section className="eval-compare eval-cost" aria-label="Eval cost planner">
    <h3>Repeated eval costs</h3>
    <p>Compare versions using visible runs with matching case names and checks. Inputs may have changed.
      This local estimate starts no runs and sets no spending limits.</p>
    <div className="ec-grid">
      <label>Planned runs<input className="sn-input" inputMode="numeric" value={count}
        onChange={e => repeat(e.target.value)} /></label>
      <label>Budget (USD)<input className="sn-input" inputMode="decimal" value={budget}
        onChange={e => limit(e.target.value)} /></label>
    </div>
    {!data ? <p role="alert">Enter 1–10,000 whole runs and a nonnegative budget below $100 million with up to six decimal places.</p> : <>
      <p>Each projection multiplies the observed 95th percentile cost of a full run by the planned count.
        This is a scenario, not a guarantee. Failed assertions count. Execution errors and zero costs
        are excluded because a missing price can appear as zero.</p>
      {data.rows.map(({version,meta,projection}) => <section className="ec-summary" key={version}>
        <strong>#{meta.ordinal} · {version || 'Unknown version'} · {meta.samples} usable runs</strong>
        {projection ? <>
          <p>Median {money(projection.median)} · p95 {money(projection.p95)} · Highest {money(projection.peak)}</p>
          <p role="status">Projected {money(projection.batch)} · {money(Math.abs(projection.remaining))}
            {projection.remaining < 0 ? ' over budget' : ' left'} · {projection.affordable} full runs fit at p95</p>
          {meta.samples < 20 && <p>Fewer than 20 samples. The observed p95 equals the highest cost.</p>}
          <details>
            <summary>Case costs by p95</summary>
            <p>Case peaks can occur on different runs. The projection uses whole runs.</p>
            <ol>{projection.cases.map(c => <li key={c.ordinal}>
              #{c.ordinal} · {set.cases[c.ordinal-1].name} · Median {money(c.median)} · p95 {money(c.p95)}
            </li>)}</ol>
          </details>
        </> : <p>No comparable priced runs.</p>}
        {Object.entries(meta.excluded).map(([key,n]) => <p key={key}>
          Excluded · {reasons[key as keyof typeof reasons]} · {n}
        </p>)}
      </section>)}
      <button className="zf-btn zf-btn-sm" type="button" onClick={() => download(costReport(data.plan,data.rows))}>
        Download cost scenario
      </button>
      <small>JSON uses version and case numbers. All amounts are in millionths of a US dollar.</small>
    </>}
  </section>
}
