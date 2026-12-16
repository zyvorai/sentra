// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useCallback, useEffect, useRef, useState } from 'react'
import { Link } from 'react-router'
import {
  acceptMemory, deleteMemoryEntry, getMemory, pinMemory, rejectMemory, setMemoryEnabled,
  type MemoryEntry, type MemoryView,
} from '../api/agentGateway'
import { splitMemory } from '../lib/triggers'
import {
  applyPins, defaults, duplicateIndex, expiry, limits, matches, previewContext, selectEntries, type Criteria,
} from '../lib/memoryReview'
import MemoryHistory from './MemoryHistory'
import { MemoryEditor, MemoryFilters, Metadata, Preview } from './MemoryTools'
import '../styles/memoryReview.css'

export default function Memory() {
  const [view,setView] = useState<MemoryView>()
  const [busy,lock] = useState(false)
  const [error,fail] = useState(false)
  const [notice,notify] = useState('')
  const [now,tick] = useState(Date.now)
  const [criteria,filter] = useState(defaults)
  const [selected,pick] = useState<string[]>([])
  const [editor,edit] = useState<MemoryEntry | 'new' | null>(null)
  const generation = useRef(0)
  const load = useCallback(async () => {
    const id = ++generation.current
    try {
      const next = await getMemory()
      if (id !== generation.current) return
      setView(next)
      tick(Date.now())
      fail(false)
    } catch {
      if (id === generation.current) fail(true)
    }
  },[])
  useEffect(() => {
    void load()
    const timer = setInterval(() => tick(Date.now()),30000)
    return () => { clearInterval(timer) }
  },[load])

  const {kept,proposed} = splitMemory(view?.items ?? view?.entries ?? [],view?.proposals)
  const preview = previewContext(kept,!!view?.enabled,now)
  const index = duplicateIndex([...kept,...proposed])
  const included = new Set(preview.included.map(e => e.id))
  const visible = selectEntries(kept,criteria,now,included,index)
  const chosen = visible.filter(e => selected.includes(e.id))
  const full = kept.length >= limits.active
  const disabled = busy || error
  function update(next:Criteria) {
    pick([])
    filter(next)
  }
  async function refresh() {
    lock(true)
    pick([])
    notify('')
    await load()
    lock(false)
  }
  async function act(message:string,action:()=>Promise<unknown>) {
    if (disabled) return
    lock(true)
    notify('')
    try {
      await action()
      edit(null)
      pick([])
      notify(message)
      await load()
    } catch {
      notify('Change unconfirmed. Check the current list before retrying. Text must not contain secrets.')
    } finally {
      lock(false)
    }
  }
  async function batch(pinned:boolean) {
    const changed = chosen.filter(e => !!e.pinned !== pinned)
    if (disabled || !changed.length || !window.confirm((pinned?'Pin ':'Unpin ')+changed.length+
      ' selected entries? This changes priority for future runs. Each entry is saved separately.')) return
    lock(true)
    notify('')
    try {
      const result = await applyPins(changed,pinned,pinMemory)
      await load()
      pick(result.failed)
      notify(result.saved+' pin changes saved. '+result.failed.length+' unconfirmed. Check remaining selections before retrying.')
    } finally {
      lock(false)
    }
  }
  function begin(entry:MemoryEntry|'new') {
    notify('')
    pick([])
    edit(entry)
  }
  return <div className="mr-page space-y-5">
    <header className="mr-line">
      <h1 className="sn-page-title">Memory</h1>
      {view && !editor && <label className="sn-switch">
        <input type="checkbox" checked={view.enabled} disabled={disabled} onChange={e => {
          const enabled = e.target.checked
          void act(enabled ? 'Memory enabled.' : 'Memory disabled. Saved entries are retained.',() => setMemoryEnabled(enabled))
        }} />
        <span>{view.enabled ? 'Memory is on' : 'Memory is off'}</span>
      </label>}
      {!editor && <button className="zf-btn" disabled={busy} onClick={refresh}>Refresh</button>}
      {view && !editor && <button className="zf-btn zf-btn-primary" disabled={disabled || !view.enabled || full}
        onClick={() => begin('new')}>Add memory</button>}
    </header>
    <Link className="auth-link" to="/app/knowledge">Search local documents in Knowledge</Link>
    {error && <p role="alert">Memory refresh failed. {view && 'The previous list may be stale. '}Refresh before making changes.</p>}
    {!view && !error && <p role="status">Loading memory…</p>}
    {notice && <p role="status">{notice}</p>}
    {editor ? <MemoryEditor entry={editor==='new'?undefined:editor} index={index} busy={busy}
      cancel={() => {edit(null);notify('')}} save={fn => act('Memory saved.',fn)} /> : view && <>
      {!view.enabled && <p>Memory is off. Existing notes are retained and excluded from agent context.</p>}
      {full && <p>Memory is full. Free space before adding an entry or accepting a suggestion.</p>}
      <Preview preview={preview} kept={kept.length} proposed={proposed.length}
        soon={kept.filter(e => expiry(e,now)==='soon').length} />
      <section className="glass-panel">
        <h2 className="sn-section">Suggested ({proposed.length})</h2>
        {!proposed.length && <p>No suggestions waiting.</p>}
        <ul className="sn-mem">
          {proposed.map(e => <li key={e.id}>
            <div className="mr-copy">{e.tainted && <strong>Untrusted source · </strong>}{e.text}
              <Metadata entry={e} index={index} />
            </div>
            <button className="zf-btn zf-btn-sm" disabled={disabled} onClick={() => {
              if (window.confirm('Reject and remove this suggestion?')) void act('Suggestion rejected.',() => rejectMemory(e.id))
            }}>Reject</button>
            <button className="zf-btn zf-btn-sm" disabled={disabled || !view.enabled || full} onClick={() => {
              if ((e.tainted || matches(index,e.text,e.id).length) &&
                !window.confirm('This suggestion has an untrusted source or matching text. Keep it as a separate memory?')) return
              void act('Suggestion kept.',() => acceptMemory(e.id))
            }}>Keep</button>
          </li>)}
        </ul>
      </section>
      <section className="glass-panel">
        <h2 className="sn-section">Remembered ({visible.length} of {kept.length})</h2>
        <MemoryFilters value={criteria} update={update} />
        <div className="mr-line mr-actions">
          <label><input type="checkbox" disabled={disabled || !visible.length}
            checked={!!visible.length && chosen.length === visible.length}
            onChange={e => pick(e.target.checked ? visible.map(i => i.id) : [])} /> Select visible ({chosen.length})</label>
          <button className="zf-btn zf-btn-sm" disabled={disabled || !chosen.some(e => !e.pinned)}
            onClick={() => void batch(true)}>Pin selected</button>
          <button className="zf-btn zf-btn-sm" disabled={disabled || !chosen.some(e => e.pinned)}
            onClick={() => void batch(false)}>Unpin selected</button>
        </div>
        <input type="search" className="sn-input" aria-label="Search remembered notes" placeholder="Search remembered notes"
          value={criteria.query} onChange={e => update({...criteria,query:e.target.value})} />
        {!visible.length ? <p className="sn-empty">{kept.length ? 'No matching notes.' : 'Nothing remembered yet.'}</p> :
          <ul className="sn-mem">
            {visible.map(e => <li key={e.id}>
              <input type="checkbox" aria-label={'Select '+e.text.slice(0,60)} checked={selected.includes(e.id)}
                disabled={disabled} onChange={ev => pick(ev.target.checked ? [...selected,e.id] : selected.filter(id => id!==e.id))} />
              <div className="mr-copy">{e.tainted && <strong>Untrusted source · </strong>}{e.text}
                <Metadata entry={e} index={index} />
                <small className="mr-meta">{included.has(e.id) ? 'In context preview' : 'Outside context preview'}</small>
              </div>
              <button className="zf-btn zf-btn-sm" disabled={disabled}
                onClick={() => void act('Pin updated.',() => pinMemory(e.id,!e.pinned))}>{e.pinned?'Unpin':'Pin'}</button>
              <button className="zf-btn zf-btn-sm" disabled={disabled} onClick={() => begin(e)}>Edit</button>
              <button className="zf-btn zf-btn-sm" disabled={disabled} onClick={() => {
                if (window.confirm('Forget this memory permanently?')) void act('Memory removed.',() => deleteMemoryEntry(e.id))
              }}>Forget</button>
            </li>)}
          </ul>}
      </section>
      <MemoryHistory onChanged={load} />
    </>}
  </div>
}
