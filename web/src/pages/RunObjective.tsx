// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useMemo, useState } from 'react'
import { Link } from 'react-router'
import type { SessionView } from '../api/agents'
import { objective, review } from '../lib/runObjective'
import { duration } from '../lib/agentInsights'

interface Props {
  rows: SessionView[]
  now: number
  agent: string
  days: number
}

function save(report: ReturnType<typeof review>['report']) {
  const blob = new Blob([JSON.stringify(report,null,2)], {type:'application/json'})
  const link = document.createElement('a')
  link.href = URL.createObjectURL(blob)
  link.download = 'run-objective.json'
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href),2000)
}

export default function RunObjective({rows,now,agent,days}: Props) {
  const [target,setTarget] = useState('99')
  const [seconds,setSeconds] = useState('60')
  const [reason,setReason] = useState('')
  const [limit,setLimit] = useState(10)
  const result = useMemo(() => {
    const goal = objective(target,seconds)
    return goal && review(rows,agent,days,now,goal)
  },[rows,now,agent,days,target,seconds])
  const current = result?.report.current
  const visible = result?.misses.filter(m => !reason || m.reason === reason) ?? []
  return <section className="glass-panel insight-panel" aria-label="Reliability planner">
    <div className="insight-line">
      <h2>Reliability planner</h2>
      <button className="zf-btn" disabled={!result} onClick={() => result && save(result.report)}>Export objective JSON</button>
    </div>
    <p>Try a completion target for the visible runs. These settings only affect this preview.
      Elapsed time includes waiting and uses the last update as the finish.</p>
    <div className="insight-fields">
      <label>Target (%)<input className="sn-input" inputMode="decimal" value={target}
        onChange={e => setTarget(e.target.value)} /></label>
      <label>Deadline (seconds)<input className="sn-input" inputMode="numeric" value={seconds}
        onChange={e => setSeconds(e.target.value)} /></label>
    </div>
    {!result || !current ? <p role="alert">Enter 0.01 to 100 percent with up to two decimal places and 1 to 9999999 whole seconds.</p> : <>
      <div role="status">
        <strong>{current.state} · {current.good} of {current.total} eligible runs completed on time</strong>
        {current.total > 0 && <p>Allowed misses at this volume · {current.allowance}. Observed · {current.missed}.
          {' '}{current.remaining < 0 ? Math.abs(current.remaining) + ' over budget.' : current.remaining + ' remaining.'}</p>}
        {current.state === 'Below target' && <p>{current.recovery === null ?
          'A perfect rate is impossible while these misses remain in the sample.' :
          'To recover with all current runs retained, the next ' + current.recovery + ' eligible runs must finish on time.'}</p>}
      </div>
      <div className="insight-scroll" role="region" aria-label="Objective windows" tabIndex={0}>
        <table><thead><tr>{['Start window','On time','Eligible','Failed','Expired','Late','Invalid timing','Other'].map(h =>
          <th key={h}>{h}</th>)}</tr></thead>
          <tbody>{[current,result.report.previous].map((s,i) => <tr key={i}>
            <th scope="row">{i ? 'Previous' : 'Current'}</th>
            <td>{s.rate === null ? '—' : (100*s.rate).toFixed(2)+'%'}</td><td>{s.total}</td>
            <td>{s.reasons.failed}</td><td>{s.reasons.expired}</td><td>{s.reasons.late}</td>
            <td>{s.invalid}</td><td>{s.excluded}</td>
          </tr>)}</tbody>
        </table>
      </div>
      <p>Both windows use current outcomes by start time. Invalid completion times and other statuses
        (including active and cancelled) are excluded. Export includes both windows as aggregates.</p>
      <div className="insight-line">
        <strong>Current misses · {visible.length}</strong>
        <select className="sn-input" aria-label="Miss reason" value={reason}
          onChange={e => { setReason(e.target.value); setLimit(10) }}>
          <option value="">All reasons</option><option value="late">Late completion</option>
          <option value="failed">Failed</option><option value="expired">Expired</option>
        </select>
      </div>
      {visible.slice(0,limit).map(({session,reason,elapsed}) =>
        <div className="insight-line" key={session.id}>
          <Link className="auth-link" to={'/app/runs/'+encodeURIComponent(session.id)}>
            {session.agent} · {session.agent_version} · {new Date(session.created_at).toLocaleString()}
          </Link>
          <span>{reason}{elapsed !== null && ' · '+duration(elapsed)}</span>
        </div>)}
      {visible.length > limit && <button className="zf-btn" onClick={() => setLimit(limit+10)}>Show more misses</button>}
    </>}
  </section>
}
