// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useState } from 'react'
import { Link } from 'react-router'
import { getKnowledgeNote, listKnowledge } from '../../api/agentGateway'
import { listSkills, publishSkill, type SkillRecord } from '../../api/agents'
import { lessonTag } from '../../lib/businessPlans'
import { bytes } from '../../lib/goalBuilder'
import { mount, pin } from '../../lib/skillPins'
import { verified } from '../../lib/skillPublication'
import {
  lessonProblem, maxLessons, pickLesson, reviewLessons, stillCurrent, type LessonReview, type Selection,
} from '../../lib/teamLessons'
import './skillPicker.css'

type Props = { catalog: SkillRecord[]; refresh: () => Promise<void> }

export default function TeamLessons(props: Props) {
  const [open, toggle] = useState(false)
  return open ? <Composer {...props} close={() => toggle(false)}/> :
    <button type="button" className="zf-btn" onClick={() => toggle(true)}>Share reviewed lessons</button>
}

function Composer({ catalog, refresh, close }: Props & { close: () => void }) {
  const [titles, list] = useState<string[]>([])
  const [items, select] = useState<Selection[]>([])
  const [id, name] = useState('')
  const [scope, restrict] = useState('')
  const [busy, lock] = useState(false)
  const [message, tell] = useState('')
  const [review, show] = useState<LessonReview>()
  const [confirmed, confirm] = useState(false)
  const [receipt, done] = useState<SkillRecord & { gate?: unknown }>()
  const problem = lessonProblem(items)
  async function run(action: () => Promise<void>, error: string) {
    lock(true)
    tell('')
    try { await action() } catch { tell(error) } finally { lock(false) }
  }
  function browse() {
    void run(async () => {
      const { items: notes } = await listKnowledge()
      const names = notes.filter(n => n.tags.includes(lessonTag)).map(n => n.title)
      list(names)
      if (!names.length) tell('No goal-lesson notes found. Save a reviewed lesson in Goals first.')
    }, 'Could not list personal notes.')
  }
  function add(title: string) {
    if (!title || items.length >= maxLessons || items.some(i => i.source.title === title)) return
    void run(async () => {
      const { note } = await getKnowledgeNote(title)
      select([...items, pickLesson(title, note)])
    }, 'Check note access, the goal-lesson tag and the 2,000 byte limit.')
  }
  function build() {
    void run(async () => {
      confirm(false)
      show(await reviewLessons(id, scope, items, catalog))
    }, 'Check the name and scope. Use a unique name or an existing lesson skill in the same scope. Versioning requires HTTPS or localhost.')
  }
  function publish() {
    if (!review || !confirmed || review.unchanged || busy) return
    void run(async () => {
      confirm(false)
      const fresh = await stillCurrent(items, review, async title => (await getKnowledgeNote(title)).note,
        async () => (await listSkills()).items)
      if (!fresh) {
        show(undefined)
        tell('A note or the catalog changed. Reload affected notes and review again.')
        await refresh()
        return
      }
      const record = await publishSkill(review.body)
      if (!verified(review.record, record) || record.scope !== review.record.scope) {
        show(undefined)
        tell('Receipt mismatch. Inspect the catalog before retrying.')
      } else {
        done(record)
        select([])
        list([])
        show(undefined)
      }
      await refresh()
    }, 'Publication unconfirmed. Check the catalog and source notes before retrying.')
  }
  return <section className="glass-panel p-6 sk-panel">
    <h2 className="sn-section">Team lessons</h2>
    {message && <p role="status">{message}</p>}
    <fieldset disabled={busy} className="sk-panel">
      {receipt ? <>
        <p role="status">{receipt.gate ? 'Stored' : 'Published'} {pin(receipt)} · verified scope {receipt.scope}</p>
        {!!receipt.gate && <p>It is not current yet: golden sets are scoring it. Follow it under Versions in the skill list.</p>}
        <code>{mount(receipt)}/SKILL.md</code>
        <p>Pin this version when deploying an agent whose scope policy allows it. Existing deployments stay unchanged.</p>
        <Link to="/app/agents" className="auth-link">Open Registry</Link>
      </> : review ? <>
        <p>{pin(review.record)} · scope {review.record.scope}</p>
        {review.current && <p>Replaces the current bundle {pin(review.current)} in full. Existing pins stay unchanged.</p>}
        <code>{review.record.digest_sha256}</code>
        <p>Complete SKILL.md · {review.record.files[0].size} bytes · non-executable</p>
        <pre className="whitespace-pre-wrap max-h-96 overflow-auto">{review.markdown}</pre>
        <button type="button" className="zf-btn" onClick={() => show(undefined)}>Edit excerpts</button>
        {review.unchanged ? <p>This version is already current.</p> : <>
          <label><input type="checkbox" checked={confirmed} onChange={e => confirm(e.target.checked)}/>
            I reviewed every line and approve sharing it with agents allowed to mount this scope.</label>
          <button type="button" className="zf-btn zf-btn-primary" disabled={!confirmed} onClick={publish}>Publish scoped skill</button>
        </>}
      </> : <>
        <p>Choose your own goal lessons. Remove private details and unsafe instructions. Edits here leave source notes unchanged.
          Published versions persist after you edit or delete a note. Skill names and scopes are catalog metadata.</p>
        <label>Skill name after lessons-<input className="input-field" value={id} maxLength={72} onChange={e => name(e.target.value)}/></label>
        <label>Required skill scope<input className="input-field" value={scope} maxLength={40} onChange={e => restrict(e.target.value)}/></label>
        <button type="button" className="zf-btn" onClick={browse}>List my goal lessons</button>
        {!!titles.length && <label>Add excerpt<select className="input-field" disabled={items.length >= maxLessons} value=""
          onChange={e => add(e.target.value)}>
          <option value="">Select a note</option>
          {titles.map(t => <option key={t} disabled={items.some(i => i.source.title === t)}>{t}</option>)}
        </select></label>}
        {items.map((item, i) => <div className="sk-panel" key={item.source.title}>
          <label>{i + 1}. {item.source.title} · {bytes(item.text)} / 2,000 bytes
            <textarea className="input-field" rows={4} value={item.text}
              onChange={e => select(items.map((v,j) => j === i ? { ...v, text: e.target.value } : v))}/>
          </label>
          <button type="button" className="zf-btn" onClick={() => select(items.filter((_,j) => i !== j))}>Remove excerpt {i + 1}</button>
        </div>)}
        {problem && <p>{problem}</p>}
        <button type="button" className="zf-btn" disabled={!!problem || !id.trim() || !scope.trim()} onClick={build}>Review complete skill</button>
      </>}
      <button type="button" className="zf-btn" onClick={close}>{receipt ? 'Close' : 'Discard and close'}</button>
    </fieldset>
  </section>
}
