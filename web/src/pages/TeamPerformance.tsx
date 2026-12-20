// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useState } from 'react'
import { listAgents, type AgentRecord, type SessionView } from '../api/agents'
import { teams } from '../lib/teamPerformance'

const fields = {
  minutes: 'Minutes saved per completion', hourly: 'Hourly labor value', charge: 'Charge per run',
  budget: 'Budget per department (0 disables)', deadline: 'Deadline in minutes', target: 'On-time target (%)',
}
const percent = (value:number|null) => value === null ? '—' : (100 * value).toFixed(1) + '%'

export default function TeamPerformance({ rows, now, days, agent }: {
  rows: SessionView[]; now: number; days: number; agent: string
}) {
  const [registry, set] = useState<AgentRecord[]>()
  const [query, search] = useState('')
  const [values, edit] = useState({minutes:'0', hourly:'0', charge:'0', budget:'0', deadline:'15', target:'95'})
  const [busy, lock] = useState(false)
  const [error, fail] = useState(false)
  async function load() {
    lock(true)
    fail(false)
    try { set((await listAgents()).items ?? []) }
    catch { set(undefined); fail(true) }
    finally { lock(false) }
  }
  const keys = Object.keys(fields) as (keyof typeof fields)[]
  const valid = keys.every(k => values[k].trim() && Number.isFinite(+values[k]) && +values[k] >= 0 && +values[k] <= 1e9) &&
    +values.deadline > 0 && +values.target > 0 && +values.target <= 100
  const report = valid && registry && teams(registry, rows, now, days, agent, query, {
    minutes:+values.minutes, hourly:+values.hourly, charge:+values.charge, budget:+values.budget,
    deadline:+values.deadline, target:+values.target,
  })
  return <details className="glass-panel insight-panel">
    <summary>Find specialists and estimate department costs</summary>
    <p>Load current deployment metadata. Match only the same agent and version in the selected time window.
      Search filters both tables. Refresh the registry after a deployment.</p>
    <button className="zf-btn" disabled={busy} onClick={load}>Load current registry</button>
    {error && <p role="alert">Registry unavailable.</p>}
    {registry && <>
      <input className="sn-input" type="search" aria-label="Find specialists" placeholder="Skill, owner, agent, role or department"
        value={query} onChange={e => search(e.target.value)}/>
      <div className="insight-line">{keys.map(k => <label key={k}>{fields[k]}
        <input className="sn-input" type="number" step="any" min="0" value={values[k]}
          onChange={e => edit({...values, [k]: e.target.value})}/></label>)}</div>
      <p>Use one currency. These are planning assumptions only. Every visible matched start incurs the entered charge.
        Only completions earn estimated labor savings. No budget is enforced.</p>
      {!valid && <p role="alert">Enter nonnegative amounts, a positive deadline and a target above 0 through 100.</p>}
      {report && <>
        <p>{report.excluded} starts excluded. On-time counts use completion by deadline over completed, failed and expired runs.
          Specialists are ordered by the lower 95% Wilson bound. This measures delivery history, not answer quality.</p>
        <div className="insight-scroll"><table>
          <thead><tr><th>Specialist</th><th>Role and skills</th><th>On time</th><th>Lower bound</th><th>Target</th></tr></thead>
          <tbody>{report.experts.map(r => <tr key={r.agent}><td>{r.agent} · {r.department}</td>
            <td>{[r.role, ...r.skills].filter(Boolean).join(' · ')}</td><td>{r.onTime}/{r.total}</td>
            <td>{percent(r.floor)}</td><td>{r.meets === null ? 'No sample' : r.meets ? 'Met' : 'Missed'}</td></tr>)}</tbody>
        </table></div>
        <div className="insight-scroll"><table>
          <thead><tr><th>Department</th><th>Runs</th><th>On time</th><th>Hours saved</th><th>Charge</th><th>Net value</th><th>ROI</th></tr></thead>
          <tbody>{report.departments.map(r => <tr key={r.department}><td>{r.department}</td><td>{r.runs}</td>
            <td>{percent(r.rate)}</td><td>{r.hours.toFixed(1)}</td><td>{r.cost.toFixed(2)}{r.over && ' · over budget'}</td>
            <td>{r.net.toFixed(2)}</td><td>{percent(r.roi)}</td></tr>)}</tbody>
        </table></div>
        <a className="auth-link" download="department-estimates.json" href={'data:application/json,' +
          encodeURIComponent(JSON.stringify({ days, now, assumptions:values, excluded:report.excluded, departments:report.departments }))}>
          Export estimates with department names</a>
      </>}
    </>}
  </details>
}
