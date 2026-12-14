// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useState } from 'react'
import { Link } from 'react-router'
import { createMemory, patchMemory, type MemoryEntry } from '../api/agentGateway'
import {
  byteLength, defaults, duplicateIndex, filters, initialForm, limits, matches, prepare,
  previewContext, type Criteria, type Form,
} from '../lib/memoryReview'

type Index = ReturnType<typeof duplicateIndex>

export function Metadata({entry,index}:{entry:MemoryEntry;index:Index}) {
  const twins = matches(index,entry.text,entry.id)
  const session = entry.source?.session_id
  return <>
    <small className="mr-meta">
      {entry.kind || 'Unspecified type'} · {entry.origin || 'Unknown origin'} · {byteLength(entry.text)} bytes
      {entry.updated_at && ' · Updated '+new Date(entry.updated_at).toLocaleString()}
      {!entry.updated_at && entry.created_at && ' · Created '+new Date(entry.created_at).toLocaleString()}
      {entry.expires_at && ' · Expires '+new Date(entry.expires_at).toLocaleString()}
    </small>
    {session && <Link className="auth-link" to={'/app/runs/'+encodeURIComponent(session)}>Source run</Link>}
    {entry.source?.thread_id && <Link className="auth-link" to={'/app/threads?'+new URLSearchParams({thread:entry.source.thread_id})}> Source conversation</Link>}
    {!!twins.length && <details>
      <summary>Matching text · {twins.length}</summary>
      {twins.map(e => <p key={e.id}>{e.tainted && 'Untrusted · '}{e.status || 'Remembered'} · {e.kind || 'Unspecified'} · {e.text}</p>)}
    </details>}
  </>
}

export function MemoryEditor({entry,index,busy,save,cancel}:{
  entry?:MemoryEntry
  index:Index
  busy:boolean
  save:(action:()=>Promise<unknown>)=>Promise<void>
  cancel:()=>void
}) {
  const [form,set] = useState(initialForm(entry))
  const result = prepare(form,entry)
  const duplicates = matches(index,form.text,entry?.id)
  const change = (patch:Partial<Form>) => set({...form,...patch})
  return <form className="glass-panel mr-editor" onSubmit={e => {
    e.preventDefault()
    if (busy || 'error' in result) return
    if ('create' in result) void save(() => createMemory(result.create))
    else if (entry) void save(() => patchMemory(entry.id,result.patch))
  }}>
    <h2 className="sn-section">{entry ? 'Edit memory' : 'Add memory'}</h2>
    <p>Agents with memory access may receive saved text on future runs. Leave out credentials and secrets.</p>
    {entry?.tainted && <strong>Untrusted source · Editing preserves this warning.</strong>}
    <label>Memory text<textarea className="sn-input" rows={4} disabled={busy} value={form.text}
      onChange={e => change({text:e.target.value})} /></label>
    <small>{byteLength(form.text.trim())} / {limits.bytes} UTF-8 bytes after trimming</small>
    <div className="mr-line">
      {!entry && <label>Type<select className="sn-input" value={form.kind} disabled={busy}
        onChange={e => change({kind:e.target.value as Form['kind']})}>
        <option value="note">Note</option><option value="fact">Fact</option><option value="preference">Preference</option>
      </select></label>}
      <label>Expiry<select className="sn-input" value={form.expiry} disabled={busy}
        onChange={e => change({expiry:e.target.value as Form['expiry']})}>
        {entry && <option value="keep">Keep current expiry</option>}
        <option value="none">No expiry</option><option value="set">Set days from save</option>
      </select></label>
      {form.expiry === 'set' && <label>Days<input className="sn-input" inputMode="numeric" value={form.days}
        disabled={busy} onChange={e => change({days:e.target.value})} /></label>}
      <label><input type="checkbox" checked={form.pinned} disabled={busy}
        onChange={e => change({pinned:e.target.checked})} /> Pin for priority</label>
    </div>
    {!!duplicates.length && <p role="status">{duplicates.length} other entries have matching text, ignoring case and whitespace. Saving keeps them separate.</p>}
    {'error' in result && <p role="status">{result.error}</p>}
    <div className="mr-line">
      <button className="zf-btn zf-btn-primary" type="submit" disabled={busy || 'error' in result}>Save memory</button>
      <button className="zf-btn" type="button" disabled={busy} onClick={cancel}>Cancel</button>
    </div>
  </form>
}

export function Preview({preview,kept,proposed,soon}:{preview:ReturnType<typeof previewContext>;kept:number;proposed:number;soon:number}) {
  return <section className="glass-panel mr-editor">
    <div className="mr-line">
      <strong>{kept} / {limits.active} remembered</strong>
      <span>{proposed} / {limits.proposed} suggestions</span>
      <span>{soon} expire within seven days</span>
    </div>
    <details className="mr-preview">
      <summary>Agent context preview · {preview.included.length} entries · {preview.bytes} / {limits.contextBytes} bytes</summary>
      <p>Estimate for your next run with an agent that requests memory. Pinned entries come first, then most recently updated.
        Selection stops at {limits.context} entries or the first note that would exceed the byte limit.
        Missing timestamps or ties can affect order.</p>
      <p>{preview.stop || 'All eligible entries fit'} · {preview.excluded} outside preview. Suggestions are never included.</p>
      <ol>{preview.included.map(e => <li key={e.id}>
        {e.pinned && 'Pinned · '}{e.tainted && <strong>Untrusted source · </strong>}{e.text}
        <small className="mr-meta">{byteLength(e.text)} bytes</small>
      </li>)}</ol>
    </details>
  </section>
}

export function MemoryFilters({value,update}:{value:Criteria;update:(next:Criteria)=>void}) {
  const change = (patch:Partial<Criteria>) => update({...value,...patch})
  return <div className="mr-line">
    <label>Show<select className="sn-input" value={value.mode} onChange={e => change({mode:e.target.value as Criteria['mode']})}>
      {Object.entries(filters).map(([id,label]) => <option key={id} value={id}>{label}</option>)}
    </select></label>
    <label>Kind<select className="sn-input" value={value.kind} onChange={e => change({kind:e.target.value})}>
      <option value="">Any kind</option><option value="fact">Fact</option>
      <option value="preference">Preference</option><option value="note">Note</option>
    </select></label>
    <label>Origin<select className="sn-input" value={value.origin} onChange={e => change({origin:e.target.value})}>
      <option value="">All origins</option><option value="agent">Agent</option><option value="user">User</option>
    </select></label>
    <label>Order<select className="sn-input" value={value.order} onChange={e => change({order:e.target.value as Criteria['order']})}>
      <option value="pinned">Pinned first</option><option value="updated">Recently updated</option>
      <option value="expiry">Soonest expiry</option><option value="size">Largest first</option>
    </select></label>
    <button className="zf-btn" onClick={() => update(defaults)}>Clear filters</button>
  </div>
}
