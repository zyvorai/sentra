// Copyright 2027 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { useCallback, useEffect, useRef, useState } from 'react'
import {
  addProjectNote, decideProjectProposal, deleteProjectNote, getProjectContext, setProjectRules,
  type NoteKind, type Project, type ProjectContext, type ProjectNote,
} from '../api/agentGateway'
import { formatUserError } from '../utils/apiError'
import ProjectRuns from './ProjectRuns'
import { Notice, Pill } from './ui'

const KINDS: NoteKind[] = ['decision', 'fact', 'note']

function Body({ note }: { note: ProjectNote }) {
  const from = note.agent ? 'proposed by ' + note.agent + (note.user_id ? ' for ' + note.user_id : '') : 'written by ' + (note.user_id ?? 'the operator')
  return <>
    <p><strong>{note.key}</strong> · {note.kind} · {from}</p>
    <p className="prj-note-text">{note.text}</p>
    {note.tainted && <p><Pill tone="bad">From a session that read untrusted content</Pill></p>}
  </>
}

/**
 * A project's rules, approved notes, the proposals waiting for a person, and its runs. `mine` is the view of a member who is
 * not an admin: the rules are read-only and only an owner or approver with write access gets the buttons.
 */
export default function ProjectMemory({ project, onClose, mine = false, canWrite = true }: {
  project: Pick<Project, 'id' | 'name'>; onClose: () => void; mine?: boolean; canWrite?: boolean
}) {
  const [context, setContext] = useState<ProjectContext | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  // `null` until edited, so a reload never overwrites what someone is typing. `base` is the revision the edit started from.
  const [draft, setDraft] = useState<{ text: string; base: number } | null>(null)
  const [note, setNote] = useState({ text: '', key: '', kind: 'decision' as NoteKind })
  const [removing, setRemoving] = useState<string | null>(null)

  // It opens above the project list, which may be off screen.
  const panel = useRef<HTMLElement>(null)
  useEffect(() => { panel.current?.focus() }, [])

  const load = useCallback(async () => {
    try { setContext(await getProjectContext(project.id, mine)); return true }
    catch (err) { setError(formatUserError(err)); return false }
  }, [project.id, mine])
  useEffect(() => { void load() }, [load])

  /** Do one change, then show what the server now has, whether or not the change went through. */
  async function act(change: () => Promise<unknown>) {
    setBusy(true)
    setError('')
    try { await change() }
    catch (err) { setError(formatUserError(err)) }
    await load()
    setBusy(false)
  }

  const decides = !mine || (canWrite && !!context?.may_decide)
  const title = 'Rules and memory of ' + project.name
  return <section ref={panel} tabIndex={-1} className="glass-panel prj-memory" aria-label={title}>
    <div className="prj-head">
      <h2>{title}</h2>
      <button className="zf-btn zf-btn-sm zf-btn-ghost" onClick={onClose}>Close</button>
    </div>
    <p>Every session of this project&rsquo;s agents gets the rules and the approved notes when it starts, if its user (when it has one) belongs to the project. A session already running keeps what it was given.</p>
    {error && <Notice tone="error">{error}</Notice>}
    {!context ? (error ? null : <p role="status">Loading rules and memory…</p>) : <>
      <section>
        <h3>Waiting for approval ({context.proposals.length})</h3>
        {context.proposals.length === 0 ? <p>Nothing is waiting.</p> : <ul className="prj-notes">{context.proposals.map(p => <li key={p.id}>
          <Body note={p} />
          {p.replaces && <p>Approving replaces: <span className="prj-note-text">{p.replaces.text}</span></p>}
          {decides && <div className="prj-actions">
            <button className="zf-btn zf-btn-sm" disabled={busy} aria-label={'Approve ' + p.key} onClick={() => void act(() => decideProjectProposal(project.id, p.id, 'approve', mine))}>Approve</button>
            <button className="zf-btn zf-btn-sm zf-btn-ghost" disabled={busy} aria-label={'Reject ' + p.key} onClick={() => void act(() => decideProjectProposal(project.id, p.id, 'reject', mine))}>Reject</button>
          </div>}
        </li>)}</ul>}
      </section>

      {mine ? <section>
        <h3>Rules</h3>
        <p className="prj-note-text">{context.rules || 'No rules.'}</p>
      </section> : <form aria-label="Project rules" onSubmit={e => {
        e.preventDefault()
        if (!draft) return
        // A refused save keeps the draft; the person decides what to do with the newer rules.
        void act(async () => { await setProjectRules(project.id, draft.base, draft.text); setDraft(null) })
      }}>
        <label>Rules (operator instructions, up to 8 KiB)
          <textarea className="sn-input" rows={6} value={draft?.text ?? context.rules}
            onChange={e => setDraft({ text: e.target.value, base: draft?.base ?? context.revision })} />
        </label>
        {draft && draft.base !== context.revision && <div className="sn-note">
          <p>The project changed while you were editing. The rules are now:</p>
          <p className="prj-note-text">{context.rules || 'No rules.'}</p>
        </div>}
        {draft && <div className="prj-actions">
          <button className="zf-btn zf-btn-sm" type="submit" disabled={busy || draft.base !== context.revision}>Save rules</button>
          {draft.base !== context.revision && <button className="zf-btn zf-btn-sm" type="button" onClick={() => setDraft({ ...draft, base: context.revision })}>Keep my text and replace theirs</button>}
          <button className="zf-btn zf-btn-sm zf-btn-ghost" type="button" onClick={() => setDraft(null)}>Discard changes</button>
        </div>}
      </form>}

      <section>
        <h3>Approved notes ({context.notes.length})</h3>
        {context.notes.length === 0 ? <p>No notes yet.</p> : <ul className="prj-notes">{context.notes.map(n => <li key={n.id}>
          <Body note={n} />
          {decides && <div className="prj-actions">
            {removing === n.id ? <>
              <button className="zf-btn zf-btn-sm" disabled={busy} onClick={() => { setRemoving(null); void act(() => deleteProjectNote(project.id, n.id, mine)) }}>Delete {n.key} for good</button>
              <button className="zf-btn zf-btn-sm zf-btn-ghost" onClick={() => setRemoving(null)}>Keep it</button>
            </> : <button className="zf-btn zf-btn-sm zf-btn-ghost" disabled={busy} aria-label={'Delete note ' + n.key} onClick={() => setRemoving(n.id)}>Delete</button>}
          </div>}
        </li>)}</ul>}
      </section>

      {decides && <form aria-label="Add a note" onSubmit={e => {
        e.preventDefault()
        void act(async () => {
          await addProjectNote(project.id, { text: note.text, kind: note.kind, ...(note.key.trim() ? { key: note.key.trim() } : {}) }, mine)
          setNote({ text: '', key: '', kind: note.kind })
        })
      }}>
        <h3>Add a note</h3>
        <label>Note (one line)<input className="sn-input" value={note.text} onChange={e => setNote({ ...note, text: e.target.value })} maxLength={2000} required /></label>
        <label>Key (optional; a note with the same key is replaced)<input className="sn-input" value={note.key} onChange={e => setNote({ ...note, key: e.target.value })} maxLength={64} pattern="[a-z0-9._\-]+" /></label>
        <label>Kind<select className="sn-input" value={note.kind} onChange={e => setNote({ ...note, kind: e.target.value as NoteKind })}>
          {KINDS.map(k => <option key={k}>{k}</option>)}
        </select></label>
        <div className="prj-actions"><button className="zf-btn zf-btn-sm" type="submit" disabled={busy}>Add note</button></div>
      </form>}
      <ProjectRuns projectId={project.id} mine={mine} />
    </>}
  </section>
}
