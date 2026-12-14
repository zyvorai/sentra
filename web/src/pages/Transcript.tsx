// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useEffect, useMemo, useState } from 'react'
import ConversationReview from './ConversationReview'
import { Link } from 'react-router'
import { threadMessages, type Thread } from '../api/agentGateway'
import { ROLE_LABEL } from '../lib/threads'
import {
  MAX_SELECTION, PAGE_SIZE, matching, readPage, renderExcerpts, toggleExcerpt, type Excerpt, type Page,
} from '../lib/transcript'
import { formatUserError } from '../utils/apiError'
import '../styles/transcript.css'

function ExportReview({ list, change }: { list: Excerpt[]; change: (next: Excerpt[]) => void }) {
  const [format, setFormat] = useState<'txt' | 'json'>('txt')
  const output = useMemo(() => renderExcerpts(list, format), [list, format])
  function download() {
    if (output.error) return
    const a = document.createElement('a')
    a.href = URL.createObjectURL(new Blob([output.text], { type: format === 'txt' ? 'text/plain;charset=utf-8' : 'application/json' }))
    a.download = 'conversation-excerpts.' + format
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 2000)
  }
  return <details className="tx-review">
    <summary>Review selection ({list.length} / {MAX_SELECTION})</summary>
    <p>Selections include other pages and hidden matches. Edit sensitive text before downloading.
      Changes affect only this local copy. Switching conversations clears the selection.</p>
    {list.map(item => <section key={item.seq}>
      <label>#{item.seq} · {ROLE_LABEL[item.role]} {item.text !== item.original && '· edited'}
        <textarea rows={3} className="sn-input" value={item.text}
          onChange={e => change(list.map(x => x === item ? { ...x, text: e.target.value } : x))} />
      </label>
      <div className="tx-row">
        <button className="zf-btn zf-btn-sm" disabled={item.text === item.original}
          onClick={() => change(list.map(x => x === item ? { ...x, text: x.original } : x))}>Restore original</button>
        <button className="zf-btn zf-btn-sm" onClick={() => change(list.filter(x => x !== item))}>Remove</button>
      </div>
    </section>)}
    <label>File format
      <select className="sn-input" value={format} onChange={e => setFormat(e.target.value === 'json' ? 'json' : 'txt')}>
        <option value="txt">Plain text</option><option value="json">JSON</option>
      </select>
    </label>
    <p>File preview · {output.bytes} bytes. Both formats are unencrypted.</p>
    <pre>{output.text}</pre>
    {output.error && <p role="alert">{output.error}</p>}
    <div className="tx-row">
      <button className="zf-btn zf-btn-primary" disabled={!!output.error} onClick={download}>Download selection</button>
      <button className="zf-btn" onClick={() => {
        if (window.confirm('Discard all selected excerpts and edits?')) change([])
      }}>Clear selection</button>
    </div>
  </details>
}

export default function Transcript({ thread }: { thread: Thread }) {
  const [review, expand] = useState(false)
  const [target, focus] = useState<number | null>(null)
  const [history, navigate] = useState([0])
  const after = history[history.length - 1]
  const [revision, refresh] = useState(0)
  const [page, show] = useState<Page | null>(null)
  const [error, fail] = useState('')
  const [query, search] = useState('')
  const [role, choose] = useState('')
  const [linked, restrict] = useState(false)
  const [list, change] = useState<Excerpt[]>([])
  useEffect(() => {
    let active = true
    threadMessages(thread.id, { after, limit: PAGE_SIZE + 1 })
      .then(response => { if (active) show(readPage(response.items, after, thread.id)) })
      .catch(e => { if (active) fail(formatUserError(e)) })
    return () => { active = false }
  }, [thread.id, after, revision])

  useEffect(() => {
    if (page && target !== null) document.getElementById('transcript-message-'+target)?.focus()
  },[page,target])

  function go(next: number[], seq:number | null = null) {
    focus(seq)
    show(null)
    fail('')
    navigate(next)
    refresh(n => n + 1)
  }
  const rows = useMemo(() => matching(page?.rows ?? [], { query, role, linked }), [page, query, role, linked])
  return <div className="tx-panel">
    <div className="tx-row">
      <button className="zf-btn zf-btn-sm" disabled={!after} onClick={() => go([0])}>First</button>
      <button className="zf-btn zf-btn-sm" disabled={!after} onClick={() => go(history.slice(0,-1))}>Previous</button>
      <span>Page {history.length}</span>
      <button className="zf-btn zf-btn-sm" disabled={!page?.next} onClick={() => page?.next && go([...history, page.next])}>Next</button>
      <button className="zf-btn zf-btn-sm" disabled={!page && !error} onClick={() => go(history)}>Refresh page</button>
    </div>
    <div className="tx-row">
      <input className="sn-input" type="search" aria-label="Search this page" placeholder="Search this page"
        value={query} onChange={e => search(e.target.value)} />
      <select className="sn-input" aria-label="Message role" value={role} onChange={e => choose(e.target.value)}>
        <option value="">All roles</option>
        {Object.entries(ROLE_LABEL).map(([key,label]) => <option key={key} value={key}>{label}</option>)}
      </select>
      <label><input type="checkbox" checked={linked} onChange={e => restrict(e.target.checked)} /> Linked runs only</label>
      <button className="zf-btn zf-btn-sm" onClick={() => { search(''); choose(''); restrict(false) }}>Reset filters</button>
    </div>
    <button type="button" className="zf-btn" aria-expanded={review} onClick={() => expand(!review)}>
      {review ? 'Hide cross-page review' : 'Review across pages'}
    </button>
    <div hidden={!review}>
      <ConversationReview visible={review} thread={thread.id} selected={list} toggle={m => change(toggleExcerpt(list,m))}
        open={(next,seq) => {
          search('')
          choose('')
          restrict(false)
          expand(false)
          go(next,seq)
        }} />
    </div>
    {page && target !== null && !page.rows.some(m => m.seq===target) &&
      <p role="alert">The scanned message is no longer on this page. Clear the scan and try again.</p>}
    {list.length > 0 && <ExportReview list={list} change={change} />}
    {error ? <p role="alert">Could not load messages. {error}</p> : !page ? <p>Loading messages…</p> :
      <p aria-live="polite">{!page.rows.length ? 'No messages on this page.' :
        rows.length + ' of ' + page.rows.length + ' messages on this page · ' + list.length + ' selected across pages'}</p>}
    <ol className="sn-transcript">
      {rows.map(m => {
        const selected = list.some(item => item.seq === m.seq)
        return <li key={m.seq} id={'transcript-message-'+m.seq} tabIndex={-1} data-role={m.role}>
          <div className="tx-row">
            <label><input type="checkbox" checked={selected} disabled={!selected && list.length >= MAX_SELECTION}
              onChange={() => change(toggleExcerpt(list, m))} /> #{m.seq} · {ROLE_LABEL[m.role]}</label>
            {m.created_at && <time dateTime={m.created_at}>{new Date(m.created_at).toLocaleString()}</time>}
            {m.session_id && <Link to={'/app/runs/' + encodeURIComponent(m.session_id)} className="sn-table-link">View run</Link>}
          </div>
          <p>{m.text}</p>
        </li>
      })}
    </ol>
  </div>
}
