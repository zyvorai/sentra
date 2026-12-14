// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router'
import { diffArtifacts } from '../api/agents'
import { artifactReport, diffView, numberDiff, type Row } from '../lib/artifactReview'

export function downloadArtifactReport(rows:Row[],comparison?:ReturnType<typeof numberDiff>) {
  const link = document.createElement('a')
  const text = JSON.stringify(artifactReport(rows,comparison),null,2)
  link.href = URL.createObjectURL(new Blob([text],{type:'application/json'}))
  link.download = 'artifact-review.json'
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href),2000)
}

function Viewer({diff,rows}:{diff:ReturnType<typeof numberDiff>;rows:Row[]}) {
  const [mode,filter] = useState('changed')
  const [query,search] = useState('')
  const [context,around] = useState(0)
  const [limit,more] = useState(100)
  const result = useMemo(() => diffView(diff.lines,mode,query,context),[diff,mode,query,context])
  const {added,removed,unchanged} = diff.summary
  return <>
    <p>{added} added · {removed} removed · {unchanged} unchanged · {diff.blocks} change groups</p>
    <div className="ar-controls">
      <input type="search" className="sn-input" aria-label="Search comparison" placeholder="Find a line"
        value={query} onChange={e => {search(e.target.value);more(100)}} />
      <select className="sn-input" aria-label="Line filter" value={mode} onChange={e => {filter(e.target.value);more(100)}}>
        <option value="changed">All changes</option><option value="add">Added</option>
        <option value="del">Removed</option><option value="all">All lines</option>
      </select>
      <select className="sn-input" aria-label="Context lines" value={context} onChange={e => {around(Number(e.target.value));more(100)}}>
        {[0,1,3,5].map(n => <option key={n} value={n}>{n} surrounding lines</option>)}
      </select>
    </div>
    <p role="status">{result.matches.size} matches · {result.rows.length} lines including context</p>
    <div className="ar-lines" role="region" aria-label="Line comparison" tabIndex={0}>
      <div className="ar-line"><strong>A</strong><strong>B</strong><span /><strong>Content</strong></div>
      {result.rows.slice(0,limit).map((line,i) => <div key={line.index}>
        {i>0 && result.rows[i-1].index+1!==line.index && <small>… lines omitted …</small>}
        <div className="ar-line" data-op={result.matches.has(line.index)?line.op:'context'}>
          <span>{line.left}</span><span>{line.right}</span>
          <strong>{line.op==='add'?'+':line.op==='del'?'−':''}</strong>
          <code>{line.line || ' '}</code>
        </div>
      </div>)}
    </div>
    {limit<result.rows.length && <button className="zf-btn" onClick={() => more(limit+100)}>Show 100 more lines</button>}
    <button className="zf-btn" onClick={() => downloadArtifactReport(rows,diff)}>Export inventory and comparison counts</button>
    <small>Includes all filtered inventory counts and the full comparison totals regardless of line filters.</small>
  </>
}

export default function ArtifactComparison({left,right,rows,swap,close}:{
  left:Row;right:Row;rows:Row[];swap:()=>void;close:()=>void
}) {
  const [diff,set] = useState<ReturnType<typeof numberDiff>>()
  const [failed,fail] = useState(false)
  const [revision,retry] = useState(0)
  const a = left.item.id, b = right.item.id
  useEffect(() => {
    let active = true
    diffArtifacts(a,b).then(value => {
      if (active) set(numberDiff(value,a,b))
    }).catch(() => {if (active) fail(true)})
    return () => { active=false }
  },[a,b,revision])
  const first = left.item.session_id, second = right.item.session_id
  return <section className="glass-panel ar-panel ar-comparison" aria-label="Artifact comparison">
    <h2>A → B</h2>
    {[left,right].map(({item},i) => <p key={item.id}>
      <strong>{i?'B':'A'} · {item.title}</strong> · {item.agent || 'Unknown agent'} · {item.created_at}
    </p>)}
    <div className="ar-controls">
      <button className="zf-btn" onClick={swap}>Swap sides</button>
      <button className="zf-btn" onClick={close}>Close comparison</button>
      {first && second && first!==second && <Link className="auth-link"
        to={'/app/runs/compare?'+new URLSearchParams({a:first,b:second})}>Compare source runs</Link>}
    </div>
    {failed ? <>
      <p role="alert">Comparison unavailable. Check access and expiry. The runtime accepts up to 2,000 lines per side.</p>
      <button className="zf-btn" onClick={() => {fail(false);retry(revision+1)}}>Retry comparison</button>
    </> : diff ? <Viewer diff={diff} rows={rows} /> : <p>Loading comparison…</p>}
  </section>
}
