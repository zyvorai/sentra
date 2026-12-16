// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { useCallback, useEffect, useState } from 'react'
import { clearMemoryHistory, getMemoryHistory, undoMemoryChange, type MemoryChange } from '../api/agentGateway'
import { describeChange, PAGE } from '../lib/memoryHistory'
import { formatUserError } from '../utils/apiError'

export function ChangeRow({ change, busy, onUndo }: { change: MemoryChange; busy: boolean; onUndo: () => void }) {
  const v = describeChange(change)
  return <li className="mr-change">
    <div className="mr-copy">
      <strong>{v.title}</strong>
      <small className="mr-meta">{new Date(change.at).toLocaleString()}</small>
      {v.detail.map((d, i) => <span key={i} className="mr-detail">{v.detail.length > 1 ? (i === 0 ? 'Before: ' : 'After: ') : ''}{d}</span>)}
      {v.note && <small className="mr-meta">{v.note}</small>}
    </div>
    {v.undoable && <button className="zf-btn zf-btn-sm" disabled={busy} onClick={onUndo}>Undo {v.title.toLowerCase()}</button>}
  </li>
}

/** Every change to your memory, newest first, each with an undo where one is possible. Removals are final. */
export default function MemoryHistory({ onChanged }: { onChanged: () => void | Promise<void> }) {
  const [items, setItems] = useState<MemoryChange[] | null>(null)
  const [shown, setShown] = useState(PAGE)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [failed, setFailed] = useState(false)
  const load = useCallback(async () => {
    try { setItems((await getMemoryHistory()).items ?? []); setFailed(false) }
    catch { setFailed(true) }
  }, [])
  useEffect(() => { void load() }, [load])

  async function undo(c: MemoryChange) {
    setBusy(true)
    setMessage('')
    try {
      await undoMemoryChange(c.seq)
      setMessage('Change undone.')
      await Promise.all([load(), onChanged()])
    } catch (e) {
      setMessage('Could not undo: ' + formatUserError(e) + ' (an entry changed since, or the change was a removal).')
    } finally { setBusy(false) }
  }
  async function clear() {
    if (!window.confirm('Clear the change history? Memory itself is kept; you will no longer be able to undo earlier changes.')) return
    setBusy(true)
    setMessage('')
    try { await clearMemoryHistory(); setMessage('History cleared.'); await load() }
    catch (e) { setMessage('Could not clear: ' + formatUserError(e)) }
    finally { setBusy(false) }
  }
  const newest = items ? [...items].sort((a, b) => b.seq - a.seq) : []
  return <section className="glass-panel">
    <div className="mr-line">
      <h2 className="sn-section">History ({newest.length})</h2>
      <button className="zf-btn zf-btn-sm" disabled={busy || !newest.length} onClick={() => void clear()}>Clear history</button>
    </div>
    {failed && <p role="alert">History could not be loaded.</p>}
    {message && <p role="status">{message}</p>}
    {items && !newest.length && <p className="sn-empty">No changes recorded yet.</p>}
    <ul className="sn-mem">
      {newest.slice(0, shown).map(c => <ChangeRow key={c.seq} change={c} busy={busy} onUndo={() => void undo(c)} />)}
    </ul>
    {newest.length > shown && <button className="zf-btn" onClick={() => setShown(shown + PAGE)}>Show more</button>}
  </section>
}
