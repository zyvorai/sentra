// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router'
import { listAgents, type AgentRecord } from '../api/agents'
import { listSchedules, type Schedule } from '../api/agentGateway'
import { useAuth } from '../contexts/AuthContext'
import {
  alternatives, offsets, contributors, maxSchedules, reasons, report, scenario, simulate, type Scenario,
} from '../lib/scheduleCapacity'
import '../styles/scheduleCapacity.css'

const utc = (ms:number) => new Date(ms).toISOString().slice(0,16).replace('T',' ')
const usd = (cost:number|null) => cost===null ? '—' : '$'+(cost/1e6).toLocaleString('en-US',{maximumFractionDigits:6})
type Model = ReturnType<typeof simulate>
type Source = {schedules:Schedule[];agents:AgentRecord[]|null;now:number}

function exportReport(value:ReturnType<typeof report>) {
  const a = document.createElement('a')
  a.href = URL.createObjectURL(new Blob([JSON.stringify(value,null,2)],{type:'application/json'}))
  a.download = 'schedule-capacity.json'
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href),2000)
}

function Peaks({model,options}:{model:Model;options:Scenario}) {
  const [limit,more] = useState(10)
  const [only,filter] = useState(false)
  const hours = model.trial.hourly.map((h,i) => ({...h,before:model.baseline.hourly[i]}))
    .filter(h => !only || h.over || h.before.over)
  return <>
    <section className="glass-panel sc-panel">
      <h2>Intervals above capacity · trial</h2>
      <p>{model.trial.periods.length} intervals. Expand to see the schedules overlapping any part of the interval.</p>
      {model.trial.periods.slice(0,limit).map(p => <details key={p.start}>
        <summary>{utc(p.start)} to {utc(p.end)} UTC · peak {p.peak}</summary>
        {contributors(model.adjusted,p,options.duration).map(r => <p key={r.schedule.id}>
          Schedule {model.adjusted.indexOf(r)+1} · <code>{r.schedule.cron}</code>
        </p>)}
      </details>)}
      {limit<model.trial.periods.length && <button className="zf-btn" onClick={() => more(limit+10)}>Show more intervals</button>}
    </section>
    <section className="glass-panel sc-panel">
      <h2>Hourly demand</h2>
      <label><input type="checkbox" checked={only} onChange={e => filter(e.target.checked)} /> Only hours above capacity in either scenario</label>
      <div className="sc-scroll" role="region" aria-label="Hourly comparison" tabIndex={0}>
        <table><thead><tr><th>From UTC</th><th>Starts</th><th>Peak</th><th>Minutes over</th></tr></thead>
          <tbody>{hours.map(h => <tr key={h.at} data-over={h.over>0}>
            <th scope="row">{utc(h.at)}</th>
            <td>{h.before.starts} → {h.starts}</td>
            <td>{h.before.peak} → {h.peak}</td>
            <td>{h.before.over} → {h.over}</td>
          </tr>)}</tbody>
        </table>
      </div>
      {!hours.length && <p>No matching hours.</p>}
    </section>
  </>
}

function Results({model,options,target,shift}:{model:Model;options:Scenario;target:string;shift:number}) {
  const {baseline:a,trial:b} = model
  const [issues,restrict] = useState(false)
  const excluded = model.rows.filter(r => r.reason==='invalid' || r.reason==='missing').length
  return <>
    <section className="glass-panel sc-panel">
      <h2>Baseline → trial</h2>
      <p>From {utc(model.first)} UTC. Each hour starts at the displayed minute.</p>
      {!!excluded && <p role="alert">{excluded} schedules excluded for invalid cron or missing bound data. Demand may be understated.</p>}
      <div className="sc-grid" role="status">
        <div>Peak sessions<strong>{a.peak} → {b.peak}</strong></div>
        <div>Minutes above capacity<strong>{a.over} → {b.over}</strong></div>
        <div>Projected starts<strong>{a.total} → {b.total}</strong></div>
        <div>Estimated spend<strong>{usd(a.cost)} → {usd(b.cost)}</strong></div>
      </div>
      {a.total!==b.total && <p role="alert">Start counts changed. Check window boundaries and stop conditions before comparing peaks.</p>}
      <button className="zf-btn" onClick={() => exportReport(report(model,options,target,shift))}>Download capacity JSON</button>
      <small>Includes scenario settings, counts and hourly totals. Omits schedule IDs, names, expressions and inputs.</small>
    </section>
    <Peaks model={model} options={options} />
    <section className="glass-panel sc-panel">
      <h2>Schedule breakdown</h2>
      <label><input type="checkbox" checked={issues} onChange={e => restrict(e.target.checked)} /> Only delayed, limited or excluded schedules</label>
      {model.adjusted.map((row,i) => {
        const s = row.schedule
        if (issues && row.reason==='projected' && !row.stopped && !row.delayed && !row.coalesced) return null
        return <article key={s.id}>
          <strong>Schedule {i+1} · {s.cron} · {reasons[row.reason]}</strong>
          <p>Starts {model.rows[i].starts.length} → {row.starts.length} · {row.delayed} delayed · {row.coalesced} ticks skipped</p>
          {row.stopped && <p>Further starts excluded · {reasons[row.stopped]}</p>}
          {!!row.starts.length && <p>First trial starts UTC · {row.starts.slice(0,3).map(utc).join(' · ')}</p>}
          {s.active_session_id && <Link className="auth-link" to={'/app/runs/'+encodeURIComponent(s.active_session_id)}>Inspect latest session</Link>}
        </article>
      })}
    </section>
  </>
}

function Suggestions({model,options,target,move}:{
  model:Model;options:Scenario;target:string;move:(n:number)=>void
}) {
  const [choices,set] = useState<ReturnType<typeof alternatives>>()
  return <section className="glass-panel sc-panel">
    <h2>Alternative offsets</h2>
    <p>Compare 14 shifts with the baseline. Keep the same number of starts and improve minutes above
      capacity or peak sessions without increasing either. Ranked by minutes over, peak and smallest shift.</p>
    <button className="zf-btn" onClick={() => set(alternatives(model,options,target))}>Find lower-conflict offsets</button>
    {choices && !choices.length && <p>No tested shift improved the baseline under these constraints.</p>}
    {choices?.slice(0,5).map(c => <article key={c.offset}>
      <p>Peak {c.peak} · {c.over} minutes above capacity</p>
      <button className="zf-btn" onClick={() => move(c.offset)}>Preview {c.offset>0?'+':''}{c.offset} minutes</button>
    </article>)}
  </section>
}

function Simulator({source,agent}:{source:Source;agent:string}) {
  const rows = useMemo(() => source.schedules.filter(s => s.agent===agent),[source,agent])
  const deployed = source.agents?.find(a => a.name===agent)?.manifest.max_concurrent_sessions
  const [hours,horizon] = useState('24')
  const [duration,length] = useState('15')
  const [capacity,capacityInput] = useState(String(deployed ?? 1))
  const [cost,price] = useState('')
  const [target,choose] = useState('')
  const [shift,move] = useState(0)
  const result = useMemo(() => {
    const options = scenario(hours,duration,capacity,cost)
    if (!options || rows.length>maxSchedules) return null
    return {options,model:simulate(rows,source.now,options,target,shift)}
  },[hours,duration,capacity,cost,rows,source.now,target,shift])
  if (rows.length>maxSchedules) return <p role="alert">This agent exceeds the local simulation limit of {maxSchedules} schedules.</p>
  return <>
    <section className="glass-panel sc-panel">
      <h2>Simulation settings</h2>
      <p>{rows.length} schedules · Deployment concurrency {deployed ?? 'unknown'}. Capacity is a scenario threshold.
        When no deployment limit is available, the initial threshold is one session.</p>
      <div className="sc-grid">
        <label>Window<select className="sn-input" value={hours} onChange={e => horizon(e.target.value)}>
          {[6,24,72,168].map(n => <option value={n} key={n}>{n} hours</option>)}
        </select></label>
        <label>Minutes per run<input className="sn-input" inputMode="numeric" value={duration} onChange={e => length(e.target.value)} /></label>
        <label>Capacity<input className="sn-input" inputMode="numeric" value={capacity} onChange={e => capacityInput(e.target.value)} /></label>
        <label>USD per run (optional)<input className="sn-input" inputMode="decimal" value={cost} onChange={e => price(e.target.value)} /></label>
        <label>Shift one schedule<select className="sn-input" value={target} onChange={e => {choose(e.target.value);move(0)}}>
          <option value="">No shift</option>
          {rows.map((s,i) => <option disabled={s.enabled===false || !!s.stopped_reason} value={s.id} key={s.id}>
            {i+1} · {s.cron}
          </option>)}
        </select></label>
        <label>Offset in minutes<select className="sn-input" disabled={!target} value={shift} onChange={e => move(Number(e.target.value))}>
          {offsets.map(n => <option key={n}>{n}</option>)}
        </select></label>
      </div>
      <button className="zf-btn" onClick={() => {choose('');move(0)}}>Remove shift</button>
      <details><summary>How the estimates work</summary>
        <p>Each schedule waits for its own prior run to finish. A delayed start absorbs elapsed ticks.
          Other schedules can overlap. The trial offsets matching UTC times. No cron expressions are changed.</p>
        <p>Current run counts, lifetime, spend and no-progress limits apply when reported. Future spend limits
          use the optional price. Progress counters stay fixed. The estimates exclude existing sessions, overdue
          starts, retries, pauses, admission failures and other traffic. Clock differences can affect results.</p>
      </details>
    </section>
    {result && target && <Suggestions key={JSON.stringify([target,hours,duration,capacity,cost])}
      {...result} target={target} move={move} />}
    {result ? <Results {...result} target={target} shift={shift} /> :
      <p role="alert">Enter 1–1,440 whole minutes, capacity of 1–100,000 and an optional nonnegative price below $1 million with up to six decimals.</p>}
  </>
}

function Planner() {
  const [source,set] = useState<Source>()
  const [agent,select] = useState('')
  const [revision,refresh] = useState(0)
  const [error,fail] = useState(false)
  useEffect(() => {
    let active=true
    Promise.all([listSchedules(),listAgents().catch(() => null)]).then(([s,a]) => {
      if (!active) return
      if (!Array.isArray(s.items)) throw new Error()
      set({schedules:s.items,agents:a?.items ?? null,now:Date.now()})
      select(s.items[0]?.agent ?? '')
    }).catch(() => {if (active) fail(true)})
    return () => {active=false}
  },[revision])
  return <div className="sc-page">
    <Link className="auth-link" to="/app/triggers">Back to triggers</Link>
    <h1 className="sn-page-title">Schedule capacity</h1>
    <p>Test a timing change against a snapshot of one agent’s recurring schedules. This page makes no changes to scheduled runs.</p>
    <button className="zf-btn" disabled={!source && !error} onClick={() => {set(undefined);fail(false);refresh(revision+1)}}>Refresh and reset</button>
    {error ? <p role="alert">Unable to load schedules. Refresh to retry.</p> : !source ? <p>Loading schedules…</p> :
      !source.schedules.length ? <p>No schedules available.</p> : <>
        {!source.agents && <p role="alert">Deployment data unavailable. Set the capacity manually.</p>}
        <label>Agent<select className="sn-input" value={agent} onChange={e => select(e.target.value)}>
          {[...new Set(source.schedules.map(s => s.agent))].sort().map(a => <option key={a}>{a}</option>)}
        </select></label>
        <Simulator key={agent} source={source} agent={agent} />
      </>}
  </div>
}

export default function ScheduleCapacity() {
  const {user} = useAuth()
  return user?.role==='admin' ? <Planner /> : <p role="alert">Administrator access required.</p>
}
