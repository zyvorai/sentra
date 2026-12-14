// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router'
import { threadMessages, type ThreadMessage } from '../api/agentGateway'
import { auditLink } from '../lib/auditInvestigation'
import { duration } from '../lib/agentInsights'
import { ROLE_LABEL } from '../lib/threads'
import { matching, MAX_SELECTION, type Excerpt } from '../lib/transcript'
import {
  analyzeMessages, emptyScan, pageHistory, scanChunk, scanReport, type Scan, type Turn,
} from '../lib/conversationScan'
import '../styles/conversationReview.css'

type Jump = (seq:number)=>void
interface Selection {
  selected:Excerpt[]
  toggle:(m:ThreadMessage)=>void
}

function download(scan:Scan) {
  const text = JSON.stringify(scanReport(scan),null,2)
  const a = document.createElement('a')
  a.href = URL.createObjectURL(new Blob([text],{type:'application/json'}))
  a.download = 'conversation-review.json'
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href),2000)
}

function SearchResults({rows,jump,selected,toggle}:{rows:ThreadMessage[];jump:Jump} & Selection) {
  const [query,search] = useState('')
  const [role,choose] = useState('')
  const [linked,restrict] = useState(false)
  const [limit,more] = useState(20)
  const found = useMemo(() => matching(rows,{query,role,linked}),[rows,query,role,linked])
  return <>
    <div className="tx-row">
      <input type="search" className="sn-input" aria-label="Search scanned messages" placeholder="Search scanned messages"
        value={query} onChange={e => {search(e.target.value);more(20)}} />
      <select className="sn-input" aria-label="Scanned role" value={role} onChange={e => {choose(e.target.value);more(20)}}>
        <option value="">All roles</option>
        {Object.entries(ROLE_LABEL).map(([key,value]) => <option key={key} value={key}>{value}</option>)}
      </select>
      <label><input type="checkbox" checked={linked} onChange={e => {restrict(e.target.checked);more(20)}} /> With run links</label>
    </div>
    <p role="status">{found.length} matches · {selected.length} excerpts selected across pages</p>
    {found.slice(0,limit).map(m => {
      const checked = selected.some(x => x.seq===m.seq)
      return <article className="cr-entry" key={m.seq}>
        <div className="tx-row">
          <label><input type="checkbox" checked={checked} disabled={!checked && selected.length>=MAX_SELECTION}
            onChange={() => toggle(m)} /> #{m.seq} · {ROLE_LABEL[m.role]}</label>
          <button className="zf-btn zf-btn-sm" onClick={() => jump(m.seq)}>Show in transcript</button>
          {m.session_id && <Link className="auth-link" to={'/app/runs/'+encodeURIComponent(m.session_id)}>Run</Link>}
        </div>
        <p className="cr-message">{m.text}</p>
      </article>
    })}
    {found.length>limit && <button className="zf-btn" onClick={() => more(limit+20)}>Show more matches</button>}
  </>
}

function ReplyTimes({turns,jump,complete}:{turns:Turn[];jump:Jump;complete:boolean}) {
  const [mode,choose] = useState('all')
  const [limit,more] = useState(20)
  const visible = turns.filter(t => mode==='missing' ? !t.reply : mode==='unknown' ? t.reply && t.wait===null : true)
  if (mode==='slow') visible.sort((a,b) => (b.wait ?? -1)-(a.wait ?? -1))
  return <>
    <p>Consecutive user messages count as one request. The interval runs from the last user message to the
      first agent reply, ignoring system messages. This includes waiting time. Missing or reversed times are excluded.</p>
    <label>Reply view<select className="sn-input" value={mode} onChange={e => {choose(e.target.value);more(20)}}>
      <option value="all">Request order</option><option value="slow">Longest wait first</option>
      <option value="missing">No reply in sample</option><option value="unknown">Invalid or missing timing</option>
    </select></label>
    {!visible.length && <p>No requests match.</p>}
    {visible.slice(0,limit).map(t => <article className="cr-entry" key={t.first.seq}>
      <strong>{t.prompts} user messages · {t.reply ? duration(t.wait) :
        complete ? 'No reply recorded at scan time' : 'Reply may be outside the scan'}</strong>
      <div className="tx-row">
        <button className="zf-btn zf-btn-sm" onClick={() => jump(t.first.seq)}>Request #{t.first.seq}</button>
        {t.reply && <button className="zf-btn zf-btn-sm" onClick={() => jump(t.reply!.seq)}>Reply #{t.reply.seq}</button>}
      </div>
    </article>)}
    {visible.length>limit && <button className="zf-btn" onClick={() => more(limit+20)}>Show more requests</button>}
  </>
}

function LinkedRuns({runs,jump}:{runs:ReturnType<typeof analyzeMessages>['runs'];jump:Jump}) {
  const [picked,pick] = useState<string[]>([])
  const [limit,more] = useState(20)
  return <>
    <p>Grouped by message session ID in first appearance order. Select two runs to compare traces.</p>
    {picked.length===2 && <Link className="auth-link" to={'/app/runs/compare?'+new URLSearchParams({a:picked[0],b:picked[1]})}>
      Compare selected runs
    </Link>}
    {!runs.length && <p>No linked runs in the sample.</p>}
    {runs.slice(0,limit).map((r,i) => <article className="cr-entry" key={r.id}>
      <label><input type="checkbox" checked={picked.includes(r.id)} disabled={picked.length===2 && !picked.includes(r.id)}
        onChange={e => pick(e.target.checked ? [...picked,r.id] : picked.filter(id => id!==r.id))} />
        Run {i+1} · {r.messages} messages · {r.replies} agent messages
      </label>
      <div className="tx-row">
        <button className="zf-btn zf-btn-sm" onClick={() => jump(r.first)}>First #{r.first}</button>
        {r.first!==r.last && <button className="zf-btn zf-btn-sm" onClick={() => jump(r.last)}>Last #{r.last}</button>}
        <Link className="auth-link" to={'/app/runs/'+encodeURIComponent(r.id)}>Run details</Link>
        <Link className="auth-link" to={auditLink(r.id)}>Audit</Link>
      </div>
    </article>)}
    {runs.length>limit && <button className="zf-btn" onClick={() => more(limit+20)}>Show more runs</button>}
  </>
}

const coverage = {more:'Partial scan',complete:'Reached end at scan time',size:'Partial · 4 MiB text limit',count:'Partial · 5,000 message limit'}
export default function ConversationReview({thread,open,selected,toggle,visible}:Selection & {
  thread:string;visible:boolean;open:(history:number[],seq:number)=>void
}) {
  const [scan,update] = useState(() => emptyScan(thread))
  const [busy,setBusy] = useState(false)
  const [issue,report] = useState('')
  const [mode,choose] = useState('Messages')
  const controller = useRef<AbortController | null>(null)
  useEffect(() => () => controller.current?.abort(),[])
  useEffect(() => { if (!visible) controller.current?.abort() },[visible])
  const stats = useMemo(() => analyzeMessages(scan.rows),[scan.rows])
  async function read() {
    if (controller.current) return
    const task = new AbortController()
    controller.current = task
    report('')
    setBusy(true)
    try {
      await scanChunk(scan,task.signal,async (after,limit,signal) =>
        (await threadMessages(thread,{after,limit},signal)).items,update)
    } catch {
      if (!task.signal.aborted) report('Could not verify the next page. Retry from the last verified page.')
    } finally {
      if (controller.current===task) {
        controller.current = null
        setBusy(false)
      }
    }
  }
  function jump(seq:number) {
    const history = pageHistory(scan,seq)
    if (history) open(history,seq)
  }
  return <section className="cr-panel" aria-label="Conversation review">
    <h3>Cross-page review</h3>
    <p>Load up to 1,000 messages per click, starting from the beginning. The scan stays in this tab.
      Stop at 5,000 messages or 4 MiB of text. Clear and scan again for new activity.</p>
    <div className="tx-row">
      {busy ? <button className="zf-btn" onClick={() => controller.current?.abort()}>Stop scan</button> :
        scan.state==='more' && <button className="zf-btn" onClick={read}>{issue ? 'Retry scan' : scan.rows.length ? 'Continue scan' : 'Scan conversation'}</button>}
      <button className="zf-btn" disabled={busy} onClick={() => {update(emptyScan(thread));report('');choose('Messages')}}>Clear scan</button>
    </div>
    {issue && <p role="alert">{issue}</p>}
    <p role="status">{coverage[scan.state]} · {scan.rows.length} messages · {scan.bytes} text bytes</p>
    {!!scan.rows.length && <>
      <p>{stats.roles.user} user · {stats.roles.assistant} agent · {stats.roles.system} system · {stats.runs.length} runs · {stats.unlinked} without run links</p>
      <p>First reply · median {duration(stats.median)} · p95 {duration(stats.p95)} · {stats.samples} measured</p>
      <div className="tx-row">
        <button className="zf-btn zf-btn-sm" disabled={busy} onClick={() => download(scan)}>Download aggregate JSON</button>
        <small>All scanned messages, without text, timestamps or IDs. Selected excerpts are managed separately.</small>
      </div>
      <div className="tx-row">
        {['Messages','Reply times','Linked runs'].map(label =>
          <button className="zf-btn zf-btn-sm" key={label} aria-pressed={mode===label} onClick={() => choose(label)}>{label}</button>)}
      </div>
      {mode==='Messages' && <SearchResults rows={scan.rows} jump={jump} selected={selected} toggle={toggle} />}
      {mode==='Reply times' && <ReplyTimes turns={stats.turns} jump={jump} complete={scan.state==='complete'} />}
      {mode==='Linked runs' && <LinkedRuns runs={stats.runs} jump={jump} />}
    </>}
  </section>
}
