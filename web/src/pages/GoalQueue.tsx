// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { Link } from 'react-router'
import { queueReport, queues, type Position } from '../lib/goalQueue'
import { auditLink } from '../lib/auditInvestigation'

export const initialQueue = {agent:'',mode:'',order:''}

function download(rows:Position[]) {
  const link = document.createElement('a')
  link.href = URL.createObjectURL(new Blob([JSON.stringify(queueReport(rows),null,2)],{type:'application/json'}))
  link.download = 'goal-queue.json'
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href),2000)
}

export function QueueFilters({all,visible,options,update}:{
  all:Position[]
  visible:Position[]
  options:typeof initialQueue
  update:(next:typeof initialQueue)=>void
}) {
  const agents = [...new Set(all.map(r => r.goal.agent).concat(options.agent).filter(Boolean))].sort()
  return <section className="gb-summary">
    <h2 className="sn-section">Goal queue · {visible.length} visible</h2>
    <p>Counts below follow all filters. Retry time is the earliest eligible start. Actual dispatch can be later.</p>
    <div className="gc-filters">
      <select className="sn-input" value={options.agent} aria-label="Queue agent"
        onChange={e => update({...options,agent:e.target.value})}>
        <option value="">Every agent</option>
        {agents.map(a => <option key={a}>{a}</option>)}
      </select>
      <select className="sn-input" value={options.mode} aria-label="Queue state"
        onChange={e => update({...options,mode:e.target.value})}>
        <option value="">Every queue state</option>
        {Object.entries(queues).map(([k,v]) => <option key={k} value={k}>{v}</option>)}
      </select>
      <select className="sn-input" value={options.order} aria-label="Queue order"
        onChange={e => update({...options,order:e.target.value})}>
        <option value="">Default order</option>
        <option value="retry">Earliest retry first</option>
        <option value="attempts">Most attempts</option>
        <option value="remaining">Most unfinished steps</option>
      </select>
    </div>
    <div className="gb-line">
      {Object.entries(queues).map(([k,label]) => {
        const count = visible.filter(r => r.queue===k).length
        return count ? <span key={k}>{label} · {count}</span> : null
      })}
    </div>
    <div className="gb-line">
      <button className="zf-btn" onClick={() => update(initialQueue)}>Reset queue filters</button>
      <button className="zf-btn" disabled={!visible.length} onClick={() => download(visible)}>Export queue counts</button>
    </div>
  </section>
}

export function CurrentStep({row}:{row:Position}) {
  const {current,queue,index,goal} = row
  return <div className="gb-summary">
    <strong>{queues[queue]}</strong>
    {current && !['closed','planning','review'].includes(queue) && <>
      <p>Step {index+1} · {current.title} · {current.attempts ?? 0} attempts of {goal.max_attempts ?? 3}</p>
      {row.retry!==null && <p>Eligible from {new Date(row.retry).toLocaleString()}</p>}
      {current.session_id && <Link className="auth-link" to={auditLink(current.session_id)}>Latest attempt audit</Link>}
    </>}
    <p>{row.remaining} unfinished · {row.skipped} skipped · {row.attempts} total step attempts</p>
  </div>
}
