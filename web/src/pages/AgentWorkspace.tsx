// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router'
import { useAuth } from '../contexts/AuthContext'
import { getKnowledgeNote, listGoals, listKnowledge, listThreads, type Thread } from '../api/agentGateway'
import { getSession, listApprovals, listSessions, sessionAction } from '../api/agents'
import { canSteer, filterRows, labels, relatedRows, reviewedInstruction, workspaceRows, type Row, type Sources } from '../lib/agentWorkspace'
import { stepProgress } from '../lib/goals'
import LiveBoard, { Dictate } from './LiveBoard'
import { mention } from '../lib/liveBoard'
import ApprovalReview from './ApprovalReview'
import GoalControls from './GoalControls'
import Transcript from './Transcript'
import '../styles/agentWorkspace.css'

function Note({ title }: { title: string }) {
  const [body, set] = useState<string>()
  useEffect(() => {
    let active = true
    getKnowledgeNote(title).then(({ note }) => {
      if (active) set(note.title === title ? note.body : 'Note unavailable.')
    }).catch(() => { if (active) set('Note unavailable.') })
    return () => { active = false }
  }, [title])
  return <><pre>{body ?? 'Reading note…'}</pre><Link className="auth-link" to="/app/notes">Manage personal notes</Link></>
}

function Instruction({ thread, refresh }: { thread: Thread; refresh: () => Promise<void> }) {
  const [text, edit] = useState('')
  const [review, show] = useState(false)
  const [busy, lock] = useState(false)
  const [status, tell] = useState('')
  const active = useRef(true)
  useEffect(() => { active.current = true; return () => { active.current = false } }, [])
  async function send() {
    const id = thread.session_id
    if (!id || busy || !review) return
    lock(true)
    let dispatched = false
    try {
      const [threads, run, approvals] = await Promise.all([listThreads(), getSession(id), listApprovals()])
      const body = reviewedInstruction(thread, threads.items.find(t => t.id === thread.id), run, approvals, text)
      if (!active.current) return
      dispatched = true
      await sessionAction(id, 'steer', body)
      edit('')
      tell('Instruction accepted. Check the run for its effect.')
    } catch {
      tell(dispatched ? 'Delivery unconfirmed. Check run events before retrying.' : 'Nothing sent. Check the run, approvals and conversation.')
    } finally {
      show(false)
      lock(false)
      if (active.current) await refresh()
    }
  }
  const size = new TextEncoder().encode(text.trim()).length
  return <fieldset className="aw-stack" disabled={busy}>
    <legend>Guide the active run</legend>
    <p>Instructions are recorded in run events. The agent must support steering. This does not post a chat message.</p>
    {review ? <>
      <strong>{thread.agent} · {thread.session_id}</strong>
      <pre>{text.trim()}</pre>
      <div className="aw-actions">
        <button className="zf-btn" onClick={() => show(false)}>Edit</button>
        <button className="zf-btn zf-btn-primary" onClick={send}>Send instruction</button>
      </div>
    </> : <>
      <Dictate append={phrase => { edit(old => [old, phrase].filter(Boolean).join(' ')); tell('') }}/>
      <textarea className="sn-input" rows={3} aria-label="Instruction" value={text} onChange={e => { edit(e.target.value); tell('') }}/>
      <button className="zf-btn" disabled={!size || size > 4096} onClick={() => show(true)}>Review instruction · {size}/4096 bytes</button>
    </>}
    {status && <p role="status">{status}</p>}
  </fieldset>
}

const empty: Sources = { threads: [], goals: [], approvals: [], notes: [], sessions: [] }

export default function AgentWorkspace() {
  const { user } = useAuth()
  return <Workspace key={JSON.stringify([user?.id, user?.tenant, user?.role])}/>
}

function Workspace() {
  const [data, set] = useState(empty)
  const [errors, warn] = useState<string[]>([])
  const [loading, wait] = useState(true)
  const [key, select] = useState('')
  const [query, search] = useState('')
  const [kind, choose] = useState('')
  const [agent, filter] = useState('')
  const [attention, restrict] = useState(false)
  const [busy, lock] = useState(false)
  const [notice, tell] = useState('')
  const generation = useRef<symbol | null>(null)
  const refresh = useCallback(async () => {
    const token = Symbol()
    generation.current = token
    wait(true)
    const results = await Promise.allSettled([listThreads(), listGoals(), listApprovals(), listKnowledge(), listSessions()])
    if (generation.current !== token) return
    const [threads, goals, approvals, notes, sessions] = results
    set({
      threads: threads.status === 'fulfilled' ? threads.value.items ?? [] : [],
      goals: goals.status === 'fulfilled' ? goals.value.items ?? [] : [],
      approvals: approvals.status === 'fulfilled' ? approvals.value ?? [] : [],
      notes: notes.status === 'fulfilled' ? notes.value.items ?? [] : [],
      sessions: sessions.status === 'fulfilled' ? sessions.value.items ?? [] : [],
    })
    warn(['conversations', 'goals', 'approvals', 'notes', 'runs'].filter((_,i) => results[i].status === 'rejected'))
    wait(false)
  }, [])
  useEffect(() => {
    void refresh()
    return () => { generation.current = null }
  }, [refresh])
  const rows = useMemo(() => workspaceRows(data), [data])
  const names = [...new Set([...rows.map(r => r.agent), ...data.sessions.map(s => s.agent), agent].filter(Boolean))].sort()
  const target = mention(query, names)
  const visible = filterRows(rows, kind, target || agent, target ? query.trim().slice(target.length + 1) : query, attention)
  const current = rows.find(r => r.key === key)
  const related = current ? relatedRows(rows, current) : []
  const [count, expand] = useState(30)
  function reset() { choose(''); search(''); filter(''); restrict(false); expand(30) }
  function open(row: Row) { select(row.key); tell('') }
  async function act(label: string, fn: () => Promise<unknown>) {
    lock(true)
    tell('')
    try { await fn() } catch { tell(label + '. Check the goal before retrying.') }
    finally { await refresh(); lock(false) }
  }
  return <div className="aw-stack">
    <header className="aw-actions">
      <h1 className="sn-page-title">Agent workspace</h1>
      <button className="zf-btn" disabled={loading || busy} onClick={refresh}>{loading ? 'Refreshing…' : 'Refresh'}</button>
      <Link className="auth-link" to="/app/goals">Build a goal</Link>
      <Link className="auth-link" to="/app/tools">Team skills</Link>
    </header>
    <LiveBoard initial={data.sessions} focus={name => { reset(); filter(name) }}/>
    {errors.length > 0 && <p role="alert">Unavailable · {errors.join(', ')}. Counts cover loaded items only.</p>}
    <div className="aw-actions">
      <button className="zf-btn" aria-pressed={!kind} onClick={() => choose('')}>All · {rows.length}</button>
      {Object.entries(labels).map(([id,label]) => <button key={id} className="zf-btn" aria-pressed={kind === id}
        onClick={() => choose(id)}>{label} · {rows.filter(r => r.kind === id).length}</button>)}
    </div>
    <div className="aw-actions">
      <input className="sn-input" type="search" aria-label="Search workspace" placeholder="@agent, title, tag or status" value={query} onChange={e => search(e.target.value)}/>
      <select className="sn-input" aria-label="Agent" disabled={!!target} value={target || agent} onChange={e => filter(e.target.value)}>
        <option value="">All agents and personal notes</option>
        {names.map(a => <option key={a}>{a}</option>)}
      </select>
      <label><input type="checkbox" checked={attention} onChange={e => restrict(e.target.checked)}/> Needs attention</label>
      <button className="zf-btn" onClick={reset}>Clear filters</button>
    </div>
    <div className="aw-grid">
      <nav className="glass-panel aw-list" aria-label="Workspace items">
        <p>{visible.length} matching · attention first</p>
        {visible.slice(0,count).map(r => <button key={r.key} aria-pressed={key === r.key} onClick={() => open(r)}>
          <small>{labels[r.kind]} · {r.status}</small>
          <strong>{r.title}</strong>
          {r.agent && <span>{r.agent}</span>}
        </button>)}
        {visible.length > count && <button onClick={() => expand(count + 30)}>Show more</button>}
      </nav>
      <section className="glass-panel aw-stack aw-detail" key={key}>
        {!current ? <p>{key ? 'Item no longer available. Choose another.' : 'Choose an item to review its details and related work.'}</p> : <>
          {!visible.includes(current) && <p>Selected item is outside the active filters.</p>}
          <h2 className="sn-section">{current.title}</h2>
          <p>{current.agent && current.agent + " · "}{current.status}</p>
          {notice && <p role="alert">{notice}</p>}
          {!!related.length && <div className="aw-actions">Same run
            {related.map(r => <button className="zf-btn" key={r.key} onClick={() => open(r)}>{labels[r.kind]} · {r.title}</button>)}
          </div>}
          {current.kind === 'approval' && <>
            <p>{current.item.prompt}</p>
            <Link className="auth-link" to={'/app/approvals?request=' + encodeURIComponent(current.item.id)}>Open in Approvals</Link>
            <ApprovalReview approval={current.item} refresh={refresh}/>
          </>}
          {current.kind === 'goal' && <>
            <p>{stepProgress(current.item.plan)}</p>
            <GoalControls goal={current.item} busy={busy} act={act}/>
          </>}
          {current.kind === 'note' && <Note key={current.item.updated_at} title={current.item.title}/>}
          {current.kind === 'conversation' && <>
            <Link className="auth-link" to={'/app/threads?thread=' + encodeURIComponent(current.item.id)}>Open in Conversations</Link>
            {!errors.includes('approvals') && canSteer(current.item, data.sessions.find(s => s.id === current.sessions[0]), data.approvals) &&
              <Instruction key={current.item.session_id} thread={current.item} refresh={refresh}/>}
            <Transcript thread={current.item}/>
          </>}
        </>}
      </section>
    </div>
  </div>
}
