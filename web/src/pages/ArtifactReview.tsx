// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import { listArtifacts, type ArtifactItem } from '../api/agents'
import { useAuth } from '../contexts/AuthContext'
import { auditLink } from '../lib/auditInvestigation'
import {
  initialFilters, inventory, predecessors, retentionLabels, selectArtifacts, summarizeArtifacts, type Row,
} from '../lib/artifactReview'
import ArtifactComparison, {downloadArtifactReport} from './ArtifactComparison'
import '../styles/artifactReview.css'

function Choice({label,values,value,update}:{
  label:string;values:(string|null|undefined)[];value:string;update:(value:string)=>void
}) {
  const options = [...new Set([...values,value].filter(Boolean))].sort()
  return <select className="sn-input" aria-label={label} value={value} onChange={e => update(e.target.value)}>
    <option value="">{label}</option>
    {options.map(v => <option key={v}>{v}</option>)}
  </select>
}

function Card({row,prior,selected,full,pick,compare}:{
  row:Row;prior?:Row;selected:boolean;full:boolean;pick:()=>void;compare:(a:string,b:string)=>void
}) {
  const {item:a,state,size} = row
  return <article className="glass-panel ar-panel">
    <h2><label><input type="checkbox" checked={selected} disabled={full && !selected} onChange={pick} /> {a.title}</label></h2>
    <p>{a.agent || 'Unknown agent'} · {a.kind} · {a.metadata?.demo || 'No use case'} · {a.created_at}</p>
    <p>{retentionLabels[state]} {a.expires_at && ' · '+a.expires_at} · {size===null?'Size unavailable':size+' text bytes'}</p>
    <div className="ar-controls">
      {a.session_id ? <>
        <Link className="auth-link" to={'/app/runs/'+encodeURIComponent(a.session_id)}>Source run</Link>
        <Link className="auth-link" to={auditLink(a.session_id)}>Run audit</Link>
      </> : <span>No source run reported</span>}
      {prior && <button className="zf-btn zf-btn-sm" onClick={() => compare(prior.item.id,a.id)}>Compare previous match</button>}
    </div>
    {typeof a.body==='string' && <details>
      <summary>Plain text preview</summary>
      <pre>{a.body.slice(0,16000)}</pre>
      {a.body.length>16000 && <small>Preview limited to the first 16,000 characters.</small>}
    </details>}
  </article>
}

function Explorer({run,clearRun}:{run:string;clearRun:()=>void}) {
  const [items,set] = useState<ArtifactItem[]>()
  const [failed,fail] = useState(false)
  const [revision,reload] = useState(0)
  const [now,tick] = useState(Date.now)
  const [filters,update] = useState(initialFilters)
  const [picked,pick] = useState<string[]>([])
  const [pair,compare] = useState<string[]>([])
  const [limit,more] = useState(20)
  const top = useRef<HTMLHeadingElement>(null)
  useEffect(() => {
    let active = true
    listArtifacts({limit:100}).then(result => {
      if (!active) return
      inventory(result,Date.now())
      set(result)
      tick(Date.now())
    }).catch(() => {if (active) fail(true)})
    const timer = setInterval(() => tick(Date.now()),15000)
    return () => {active=false;clearInterval(timer)}
  },[revision])
  const rows = useMemo(() => inventory(items ?? [],now).filter(r => !run || r.item.session_id===run),[items,now,run])
  const shown = useMemo(() => selectArtifacts(rows,filters),[rows,filters])
  const prior = useMemo(() => predecessors(shown),[shown])
  const totals = summarizeArtifacts(shown)
  const selected = picked.filter(id => shown.some(r => r.item.id===id))
  const [left,right] = pair.map(id => shown.find(r => r.item.id===id))
  function change(values:Partial<typeof initialFilters>) {
    update({...filters,...values})
    pick([])
    compare([])
    more(20)
  }
  function open(a:string,b:string) {
    pick([a,b])
    compare([a,b])
    top.current?.focus()
  }
  return <div className="ar-page">
    <Link className="auth-link" to="/app/merion/history">Back to history</Link>
    <h1 ref={top} tabIndex={-1} className="sn-page-title">Artifact review</h1>
    <p>Up to 100 recent visible outputs. Expiry uses the browser clock. A previous match shares a title,
      agent, kind and use case in the filtered results. Verify the relationship before relying on it.</p>
    <div className="ar-controls">
      <button className="zf-btn" disabled={!items && !failed} onClick={() => {
        set(undefined);fail(false);pick([]);compare([]);more(20);reload(revision+1)
      }}>Refresh inventory</button>
      {run && <button className="zf-btn" onClick={clearRun}>Remove source run filter</button>}
    </div>
    {run && <p>Only showing artifacts from run {run} within this recent sample.</p>}
    {failed ? <p role="alert">Artifact list unavailable. Check your access and refresh.</p> :
      !items ? <p>Loading artifacts…</p> : <>
        {items.length>=100 && <p>Sample limit reached. Older outputs may be missing.</p>}
        <section className="glass-panel ar-panel" aria-label="Inventory">
          <div className="ar-controls">
            <input className="sn-input" type="search" aria-label="Search artifacts" placeholder="Title, agent, run or goal"
              value={filters.query} onChange={e => change({query:e.target.value})} />
            <label><input type="checkbox" checked={filters.body} onChange={e => change({body:e.target.checked})} /> Include available body text</label>
          </div>
          <div className="ar-controls">
            <Choice label="All agents" values={rows.map(r => r.item.agent)} value={filters.agent} update={agent => change({agent})} />
            <Choice label="All kinds" values={rows.map(r => r.item.kind)} value={filters.kind} update={kind => change({kind})} />
            <Choice label="All use cases" values={rows.map(r => r.item.metadata?.demo)} value={filters.useCase} update={useCase => change({useCase})} />
            <select aria-label="Expiry" className="sn-input" value={filters.expiry} onChange={e => change({expiry:e.target.value})}>
              <option value="">Any expiry</option>
              {Object.entries(retentionLabels).filter(([key]) => key!=='expired').map(([key,label]) => <option key={key} value={key}>{label}</option>)}
            </select>
            <select aria-label="Source" className="sn-input" value={filters.source} onChange={e => change({source:e.target.value})}>
              <option value="">Any source</option><option value="linked">Linked to run</option><option value="missing">Missing source run</option>
            </select>
            <select aria-label="Artifact order" className="sn-input" value={filters.order} onChange={e => change({order:e.target.value})}>
              <option value="newest">Newest first</option><option value="oldest">Oldest first</option>
              <option value="expiry">Soonest expiry</option><option value="size">Largest text first</option>
            </select>
          </div>
          <p role="status">{totals.count} artifacts · {totals.runs} source runs · {totals.unlinked} unlinked · {totals.states.today} expire within 24 hours</p>
          <p>{totals.bytes} known text bytes · {totals.unknown} bodies unavailable. Changing filters clears selections.</p>
          <div className="ar-controls">
            <button className="zf-btn" onClick={() => change(initialFilters)}>Clear filters</button>
            <button className="zf-btn" disabled={!shown.length} onClick={() => downloadArtifactReport(shown)}>Export counts</button>
            <button className="zf-btn" disabled={selected.length!==2} onClick={() => open(selected[0],selected[1])}>Compare in selection order ({selected.length}/2)</button>
          </div>
        </section>
        {left && right ? <ArtifactComparison key={JSON.stringify(pair)} left={left} right={right} rows={shown}
          swap={() => open(right.item.id,left.item.id)} close={() => {compare([]);pick([])}} /> :
          !!pair.length && <p role="alert">An output is no longer available. Select another pair.</p>}
        {!shown.length && <p>No artifacts match this scope.</p>}
        {shown.slice(0,limit).map(row => <Card key={row.item.id} row={row} prior={prior.get(row.item.id)}
          selected={selected.includes(row.item.id)} full={selected.length===2} compare={open}
          pick={() => {
            compare([])
            pick(selected.includes(row.item.id)?selected.filter(id => id!==row.item.id):[...selected,row.item.id])
          }} />)}
        {shown.length>limit && <button className="zf-btn" onClick={() => more(limit+20)}>Show more artifacts</button>}
      </>}
  </div>
}

export default function ArtifactReview() {
  const {user} = useAuth()
  const [params,change] = useSearchParams()
  const run = params.get('run') ?? ''
  if (user?.role!=='admin') return <p role="alert">Administrator access required.</p>
  return <Explorer key={run} run={run} clearRun={() => change({})} />
}
