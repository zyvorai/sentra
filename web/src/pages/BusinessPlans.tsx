// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import GoalLearning from './GoalLearning'
import { useState } from 'react'
import { getKnowledgeNote, listKnowledge, putKnowledgeNote, type Goal } from '../api/agentGateway'
import { businessDraft, lessonTag, playbooks, reflection } from '../lib/businessPlans'
import { bytes, type Draft } from '../lib/goalBuilder'

function Retrospective({ report, saved, lock }: { report: NonNullable<ReturnType<typeof reflection>> | { phase: 'pattern'; suggestion: string }; saved: (text: string) => void; lock: (value: boolean) => void }) {
  const [text, edit] = useState(report.suggestion)
  const [notice, tell] = useState('')
  async function save() {
    lock(true)
    try {
      const title = 'Lesson ' + report.phase + ' ' + new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC ' + crypto.randomUUID()
      await putKnowledgeNote(title, text.trim(), [lessonTag])
      saved(text.trim())
      tell('Saved in your personal notes and loaded for review below.')
    } catch {
      tell('Save unconfirmed. Check your notes before retrying.')
    } finally {
      lock(false)
    }
  }
  return <fieldset className="gb-step">
    <legend>Review a suggested lesson</legend>
    {report.phase !== 'pattern' && <p>{report.phase === 'done' ? 'Completed' : 'Stopped'} · {report.approvals} approval steps ·
      {' '}steps with retries {report.retries.join(', ') || 'none'}</p>}
    <p>Suggestions use status and attempt counts. Verify the cause yourself. Only the edited text is saved.</p>
    <label>Lesson for future goals<textarea className="sn-input" rows={4} value={text}
      onChange={e => { edit(e.target.value); tell('') }}/></label>
    <button type="button" className="zf-btn" disabled={!text.trim() || bytes(text) > 2000 || !!notice}
      onClick={save}>Save reviewed lesson to personal notes</button>
    {notice && <p role="status">{notice}</p>}
  </fieldset>
}

export default function BusinessPlans({ goals, agent, load }: {
  goals: Goal[]; agent: string; load: (draft: Draft) => void
}) {
  const [index, choose] = useState(0)
  const [brief, write] = useState('')
  const [source, select] = useState('')
  const [pattern, suggest] = useState('')
  const [lesson, edit] = useState('')
  const [approved, approve] = useState(false)
  const [titles, list] = useState<string[]>([])
  const [busy, lock] = useState(false)
  const [notice, tell] = useState('')
  const book = playbooks[index]
  const history = goals.filter(g => reflection(g))
  const selected = history.find(g => g.id === source)
  const draft = businessDraft(book, agent, brief, approved ? lesson : '')
  function preview(text: string) {
    edit(text)
    approve(false)
  }
  async function read(title?: string) {
    lock(true)
    tell('')
    if (title) preview('')
    try {
      if (title) {
        const { note } = await getKnowledgeNote(title)
        if (note.title !== title || !note.tags.includes(lessonTag) || bytes(note.body) > 2000) throw new Error()
        preview(note.body)
      } else {
        const { items } = await listKnowledge()
        const names = items.filter(n => n.tags.includes(lessonTag)).map(n => n.title)
        list(names)
        if (!names.length) tell('No personal notes tagged goal-lesson yet.')
      }
    } catch {
      tell('Cannot load lessons. Check note access, the goal-lesson tag and the 2,000 byte limit.')
    } finally {
      lock(false)
    }
  }
  return <details className="gb-step">
    <summary>Business playbooks and lessons</summary>
    <fieldset className="gb-body" disabled={busy}>
      <label>Business workflow<select className="sn-input" value={index} onChange={e => {
        choose(Number(e.target.value)); write(''); preview(''); select(''); suggest('')
      }}>
        {playbooks.map((p,i) => <option key={p.area} value={i}>{p.area} · {p.title}</option>)}
      </select></label>
      <ol>{book.tasks.map(task => <li key={task}>{task}</li>)}</ol>
      <p>Each step gets the same brief. Switching workflows clears it. Use redacted data and a read-only agent.
        The final approval controls step completion. Instructions alone cannot restrict tool access.</p>
      <label>{book.brief}<textarea className="sn-input" rows={4} value={brief} onChange={e => write(e.target.value)}/></label>
      <p>{bytes(brief)} / 10,000 brief bytes</p>
      <GoalLearning key={book.area} goals={goals} book={book} lesson={lesson}
        propose={text => { select(''); suggest(text) }}/>
      {pattern && <>
        <Retrospective key={pattern} report={{ phase: 'pattern', suggestion: pattern }} saved={preview} lock={lock}/>
        <button type="button" className="zf-btn" onClick={() => suggest('')}>Dismiss suggestion</button>
      </>}
      {!!history.length && <label>Learn from a past goal<select className="sn-input" value={source}
        onChange={e => { suggest(''); select(e.target.value) }}>
        <option value="">Choose a completed or stopped goal</option>
        {history.map(g => <option key={g.id} value={g.id}>{g.title}</option>)}
      </select></label>}
      {selected && <Retrospective key={selected.id} report={reflection(selected)!} saved={preview} lock={lock}/>}
      <div className="gb-line">
        <button type="button" className="zf-btn" onClick={() => read()}>List personal lessons</button>
        {!!titles.length && <label>Preview a lesson<select className="sn-input" value=""
          onChange={e => { if (e.target.value) void read(e.target.value) }}>
          <option value="">Choose a note</option>
          {titles.map(title => <option key={title}>{title}</option>)}
        </select></label>}
      </div>
      {notice && <p role="status">{notice}</p>}
      {lesson && <>
        <pre>{lesson}</pre>
        <label><input type="checkbox" checked={approved} onChange={e => approve(e.target.checked)}/>
          Include this text in all three step inputs. It will be visible to the selected agent and goal readers.</label>
        <button type="button" className="zf-btn" onClick={() => preview('')}>Remove lesson</button>
      </>}
      {brief.trim() && !draft && <p role="alert">Shorten the brief to fit the input limits.</p>}
      <button type="button" className="zf-btn" disabled={!draft} onClick={() => {
        if (draft) { load(draft); write(''); preview(''); select(''); suggest('') }
      }}>Load editable plan</button>
    </fieldset>
  </details>
}
