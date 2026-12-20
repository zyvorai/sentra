// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useEffect, useRef, useState } from 'react'
import { getSession, type AgentRecord, type SessionView } from '../api/agents'
import { guestResult } from '../api/swarmMonitor'
import type { Seat, Ticket } from '../api/operationsLab'
import { answerText, captureFrame, roundtable, type Excerpt } from '../lib/roundtable'

function Reply({ run, include, full }: {run:SessionView; include:(item:Excerpt)=>void; full:boolean}) {
  const [text, edit] = useState('')
  const [error, fail] = useState('')
  const [busy, lock] = useState(false)
  const controller = useRef<AbortController | null>(null)
  useEffect(() => () => controller.current?.abort(),[])
  async function read() {
    const request = new AbortController()
    controller.current = request
    lock(true)
    fail('')
    try {
      const current = await getSession(run.id)
      if (current.id !== run.id || current.agent !== run.agent || current.request_id !== run.request_id ||
          current.agent_version !== run.agent_version || current.status !== 'completed') throw Error()
      request.signal.throwIfAborted()
      edit(answerText(await guestResult(run.id,AbortSignal.any([request.signal,AbortSignal.timeout(30000)]))))
    } catch {
      fail('Check completion and event access. The result must be text or a final text field up to 16 KiB.')
    } finally { lock(false) }
  }
  return <article>
    <strong>{run.agent} · {run.id}</strong>
    <button type="button" disabled={busy} onClick={read}>Read completed answer</button>
    {error && <p role="alert">{error}</p>}
    {text && <>
      <label>Edit for sharing<textarea rows={4} value={text} onChange={e => edit(e.target.value)}/></label>
      <button type="button" disabled={full || !text.trim() || new TextEncoder().encode(text).length > 2048}
        onClick={() => { include({speaker:run.agent,text}); edit('') }}>Include edited excerpt · up to 2 KiB</button>
      <button type="button" onClick={() => edit('')}>Clear reply</button>
    </>}
  </article>
}

export default function AgentRoundtable({ team, seats, disabled, review }: {
  team:AgentRecord[]; seats:Seat[]; disabled:boolean; review:(tickets:Ticket[])=>void
}) {
  const [question, edit] = useState('')
  const [items, collect] = useState<Excerpt[]>([])
  const [image, show] = useState('')
  const [attach, allow] = useState(false)
  const [busy, lock] = useState(false)
  const [error, fail] = useState('')
  const request = useRef<AbortController | null>(null)
  useEffect(() => () => request.current?.abort(),[])
  const runs = seats.flatMap(s => (s.ticket.request.input as {schema?:string}).schema === 'sentra.roundtable.v1' && s.run ? [s.run] : [])
  async function capture() {
    request.current = new AbortController()
    lock(true)
    fail('')
    show('')
    allow(false)
    try { show(await captureFrame(request.current.signal)) }
    catch { fail('No frame captured. Check browser support or choose another window.') }
    finally { lock(false) }
  }
  function prepare() {
    try {
      const tickets = roundtable(team,crypto.randomUUID().replaceAll('-', ''),question,items,attach ? image : '')
      review(tickets)
      fail('')
      allow(false)
    } catch (e) { fail(e instanceof Error ? e.message : 'Cannot prepare round.') }
  }
  return <details>
    <summary>Moderated agent roundtable</summary>
    <fieldset disabled={disabled || busy}>
      <section>
        <p>Choose up to three agents above. In order they propose, challenge and verify. Each round starts new sessions.
          Only the agenda, selected excerpts and an explicitly attached image are shared. Deployed permissions still apply.</p>
        <strong>{team.map(a => '@'+a.name).join(' · ') || 'Select participants'}</strong>
        <label>Agenda · start with @name to address one participant
          <textarea rows={3} value={question} onChange={e => edit(e.target.value)}/></label>
        <p>Read previous answers on demand. Redact sensitive details before sharing. The speaker label identifies the source of your edit.</p>
        <div className="lab-grid">{runs.map(run => <Reply key={run.id} run={run} full={items.length >= 6}
          include={item => collect(old => [...old,item])}/>)}</div>
        {items.map((item,i) => <div key={i}>
          <strong>{item.speaker}</strong><pre>{item.text}</pre>
          <button type="button" onClick={() => collect(items.filter((_,j) => i !== j))}>Remove excerpt {i+1}</button>
        </div>)}
        <p>Choose a non-sensitive window. Capture takes one local frame and stops sharing. Check the entire image.
          An attachment becomes stored session input and may reach the agent's provider. Use image-compatible agents.</p>
        <button type="button" onClick={capture}>Capture one frame</button>
        {image && <>
          <img src={image} alt="Local preview of selected window"/>
          <label><input type="checkbox" checked={attach} onChange={e => allow(e.target.checked)}/> Attach this frame to this round</label>
          <button type="button" onClick={() => { show(''); allow(false) }}>Discard frame</button>
        </>}
        {error && <p role="alert">{error}</p>}
        <div className="lab-actions">
          <button type="button" disabled={!team.length || !question.trim()} onClick={prepare}>Review round and recipients</button>
          <button type="button" onClick={() => { edit(''); collect([]); show(''); allow(false); fail('') }}>Clear agenda and attachments</button>
        </div>
      </section>
    </fieldset>
  </details>
}
