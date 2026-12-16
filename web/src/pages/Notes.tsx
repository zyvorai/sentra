// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { useCallback, useEffect, useMemo, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import {
  deleteKnowledgeNote, getKnowledgeNote, knowledgeGraph, listKnowledge, putKnowledgeNote, searchKnowledge,
  type KnowledgeGraph, type KnowledgeNote, type KnowledgeSummary,
} from '../api/agentGateway'
import { allTags, connections, filterNotes, missingNotes, noteProblem, parseTags, type Connection } from '../lib/notes'
import { formatUserError } from '../utils/apiError'
import { Notice, Segmented } from '../components/ui'
import '../styles/notes.css'

type Detail = { note: KnowledgeNote; links: { title: string; exists: boolean }[]; backlinks: string[] }
type Hit = { title: string; tags: string[]; snippet: string }

export function ConnectionList({ rows, open }: { rows: Connection[]; open: (t: string) => void }) {
  if (!rows.length) return <p className="sn-empty">No links yet. Write [[Another note]] inside a note to link to it.</p>
  return <ul className="nt-links">{rows.map((c, i) => <li key={i}>
    <button className="auth-link" onClick={() => open(c.from)}>{c.from}</button>
    {' → '}
    {c.exists ? <button className="auth-link" onClick={() => open(c.to)}>{c.to}</button> : <span>{c.to} (no note yet)</span>}
  </li>)}</ul>
}

function Editor({ initial, onSaved, onCancel }: { initial?: KnowledgeNote; onSaved: (title: string) => void; onCancel: () => void }) {
  const [title, setTitle] = useState(initial?.title ?? '')
  const [body, setBody] = useState(initial?.body ?? '')
  const [tags, setTags] = useState((initial?.tags ?? []).join(', '))
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  async function save(e: React.FormEvent) {
    e.preventDefault()
    const parsed = parseTags(tags)
    const problem = noteProblem(title, parsed)
    if (problem) return setError(problem)
    setBusy(true)
    setError('')
    try { await putKnowledgeNote(title.trim(), body, parsed); onSaved(title.trim()) }
    catch (err) { setError(formatUserError(err)) }
    finally { setBusy(false) }
  }
  return <form className="glass-panel nt-form" onSubmit={save} aria-label={initial ? 'Edit note' : 'New note'}>
    <h2>{initial ? 'Edit note' : 'New note'}</h2>
    <label>Title<input className="sn-input" value={title} onChange={e => setTitle(e.target.value)} readOnly={!!initial} required /></label>
    <label>Note (link to another with [[Title]])
      <textarea className="sn-input" rows={10} value={body} onChange={e => setBody(e.target.value)} /></label>
    <label>Tags (comma or space separated)<input className="sn-input" value={tags} onChange={e => setTags(e.target.value)} /></label>
    <p>Notes are private to you. Do not put secrets in them.</p>
    {error && <p role="alert">{error}</p>}
    <div className="nt-actions">
      <button className="zf-btn" type="submit" disabled={busy}>Save note</button>
      <button className="zf-btn zf-btn-ghost" type="button" onClick={onCancel}>Cancel</button>
    </div>
  </form>
}

export default function Notes() {
  const [items, setItems] = useState<KnowledgeSummary[] | null>(null)
  const [graph, setGraph] = useState<KnowledgeGraph | null>(null)
  const [view, setView] = useState<'notes' | 'connections'>('notes')
  const [tag, setTag] = useState('')
  const [query, setQuery] = useState('')
  const [hits, setHits] = useState<Hit[] | null>(null)
  const [detail, setDetail] = useState<Detail | null>(null)
  const [editor, setEditor] = useState<{ note?: KnowledgeNote } | null>(null)
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')

  const load = useCallback(async () => {
    const [l, g] = await Promise.allSettled([listKnowledge(), knowledgeGraph()])
    if (l.status === 'fulfilled') { setItems(l.value.items ?? []); setError('') } else setError(formatUserError(l.reason))
    if (g.status === 'fulfilled') setGraph(g.value)
  }, [])
  useEffect(() => { void load() }, [load])

  const open = useCallback(async (title: string) => {
    setMessage('')
    try { setDetail(await getKnowledgeNote(title)); setView('notes') }
    catch (e) { setError(formatUserError(e)) }
  }, [])
  async function search(e: React.FormEvent) {
    e.preventDefault()
    if (!query.trim()) return setHits(null)
    try { setHits((await searchKnowledge(query.trim())).items ?? []) } catch (err) { setError(formatUserError(err)) }
  }
  async function remove(title: string) {
    if (!window.confirm(`Delete the note "${title}" permanently? Links to it will point at nothing.`)) return
    try { await deleteKnowledgeNote(title); setDetail(null); setMessage('Note deleted.'); await load() }
    catch (e) { setError(formatUserError(e)) }
  }

  const shown = useMemo(() => filterNotes(items ?? [], tag, hits ? '' : query), [items, tag, query, hits])
  const tags = useMemo(() => allTags(items ?? []), [items])
  const rows = useMemo(() => graph ? connections(graph) : [], [graph])
  const missing = useMemo(() => graph ? missingNotes(graph) : [], [graph])

  return <div className="nt space-y-5">
    <header className="nt-head">
      <div><h1 className="sn-page-title">Notes</h1>
        <p className="sn-page-sub">Your own linked notes. Write [[Title]] to link one note to another; backlinks and gaps are worked out for you.</p></div>
      <div className="nt-actions">
        <button className="zf-btn" onClick={() => void load()}><RefreshCw size={16} />Refresh</button>
        {!editor && <button className="zf-btn" onClick={() => { setDetail(null); setEditor({}) }}>New note</button>}
      </div>
    </header>
    {error && <Notice tone="error">{error}</Notice>}
    {message && <p role="status">{message}</p>}
    {editor ? <Editor initial={editor.note} onCancel={() => setEditor(null)}
      onSaved={t => { setEditor(null); setMessage('Note saved.'); void load(); void open(t) }} /> : <>
      <Segmented label="Show" value={view} onChange={setView}
        options={[{ value: 'notes', label: 'Notes (' + (items?.length ?? 0) + ')' }, { value: 'connections', label: 'Connections (' + rows.length + ')' }]} />
      {view === 'connections' ? <section className="glass-panel nt-box">
        <h2>All links</h2>
        <ConnectionList rows={rows} open={t => void open(t)} />
        {graph?.truncated && <p>The graph is large; only part of it is shown.</p>}
        {!!graph?.orphans?.length && <><h3>Notes with no links ({graph.orphans.length})</h3>
          <ul className="nt-links">{graph.orphans.map(o => <li key={o}><button className="auth-link" onClick={() => void open(o)}>{o}</button></li>)}</ul></>}
        {!!missing.length && <><h3>Linked to but not written yet</h3>
          <ul className="nt-links">{missing.map(m => <li key={m.title}>{m.title} · linked from {m.links} {m.links === 1 ? 'place' : 'places'}</li>)}</ul></>}
      </section> : <div className="nt-grid">
        <section className="glass-panel nt-box">
          <form onSubmit={search} className="nt-search" role="search">
            <input type="search" className="sn-input" aria-label="Search notes" placeholder="Search titles, tags and text" value={query}
              onChange={e => { setQuery(e.target.value); if (!e.target.value) setHits(null) }} />
            <button className="zf-btn zf-btn-sm" type="submit">Search</button>
          </form>
          <label>Tag<select className="sn-input" value={tag} onChange={e => setTag(e.target.value)}>
            <option value="">All tags</option>{tags.map(t => <option key={t}>{t}</option>)}</select></label>
          {!items ? (error ? null : <p role="status">Loading notes…</p>) : hits ? <>
            <p aria-live="polite">{hits.length} {hits.length === 1 ? 'match' : 'matches'} for “{query.trim()}”</p>
            <ul className="nt-list">{hits.map(h => <li key={h.title}><button className="auth-link" onClick={() => void open(h.title)}>{h.title}</button>
              <small>{h.snippet}</small></li>)}</ul></> :
            !shown.length ? <p className="sn-empty">{items.length ? 'No matching notes.' : 'No notes yet. Write your first with New note.'}</p> :
              <ul className="nt-list">{shown.map(n => <li key={n.title}>
                <button className="auth-link" onClick={() => void open(n.title)}>{n.title}</button>
                <small>{n.links_out} out · {n.links_in} in{n.tags.length ? ' · ' + n.tags.join(', ') : ''}</small></li>)}</ul>}
        </section>
        <section className="glass-panel nt-box" aria-live="polite">
          {!detail ? <p className="sn-empty">Pick a note to read it.</p> : <>
            <h2>{detail.note.title}</h2>
            <p className="nt-body">{detail.note.body || 'Empty note.'}</p>
            {detail.note.tags.length > 0 && <p>Tags: {detail.note.tags.join(', ')}</p>}
            <h3>Links ({detail.links.length})</h3>
            {detail.links.length ? <ul className="nt-links">{detail.links.map(l => <li key={l.title}>
              {l.exists ? <button className="auth-link" onClick={() => void open(l.title)}>{l.title}</button> : <span>{l.title} (no note yet)</span>}</li>)}</ul> : <p>None.</p>}
            <h3>Linked from ({detail.backlinks.length})</h3>
            {detail.backlinks.length ? <ul className="nt-links">{detail.backlinks.map(b => <li key={b}>
              <button className="auth-link" onClick={() => void open(b)}>{b}</button></li>)}</ul> : <p>No other note links here.</p>}
            <div className="nt-actions">
              <button className="zf-btn zf-btn-sm" onClick={() => setEditor({ note: detail.note })}>Edit {detail.note.title}</button>
              <button className="zf-btn zf-btn-sm zf-btn-ghost" onClick={() => void remove(detail.note.title)}>Delete {detail.note.title}</button>
            </div></>}
        </section>
      </div>}
    </>}
  </div>
}
