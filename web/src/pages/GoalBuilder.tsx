// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useMemo, useRef, useState } from 'react'
import BusinessPlans from './BusinessPlans'
import { createGoal, type Goal } from '../api/agentGateway'
import {
  blank, bytes, copyGoal, decodeTemplate, encodeTemplate, inspect, maxFile, maxSteps, rearrange,
  step, templates, type Draft, type DraftStep,
} from '../lib/goalBuilder'
import '../styles/goalBuilder.css'

function Editor({item,index,count,change,move}:{
  item:DraftStep
  index:number
  count:number
  change:(patch:Partial<DraftStep>)=>void
  move:(action:Parameters<typeof rearrange>[2])=>void
}) {
  return <fieldset className="gb-step">
    <legend>Step {index+1}</legend>
    <label>Step title<input className="sn-input" value={item.title}
      onChange={e => change({title:e.target.value})} /></label>
    <label>Instructions<textarea className="sn-input" rows={2} value={item.detail}
      onChange={e => change({detail:e.target.value})} /></label>
    <label><input type="checkbox" checked={item.approval}
      onChange={e => change({approval:e.target.checked})} /> Require approval to complete this step</label>
    {item.approval && <label>Approval reason ({[...item.reason.trim()].length}/240)
      <textarea className="sn-input" rows={2} value={item.reason} onChange={e => change({reason:e.target.value})} />
    </label>}
    <label>Optional JSON input<textarea className="sn-input" spellCheck={false} rows={2}
      value={item.input} onChange={e => change({input:e.target.value})} /></label>
    <div className="gb-line">
      <button className="zf-btn" disabled={!index} onClick={() => move('up')}>Move up</button>
      <button className="zf-btn" disabled={index===count-1} onClick={() => move('down')}>Move down</button>
      <button className="zf-btn" disabled={count>=maxSteps} onClick={() => move('duplicate')}>Duplicate</button>
      <button className="zf-btn" onClick={() => move('remove')}>Remove</button>
    </div>
  </fieldset>
}

function download(value:string) {
  const link = document.createElement('a')
  link.href = URL.createObjectURL(new Blob([value],{type:'application/json'}))
  link.download = 'goal-template.json'
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href),2000)
}

export default function GoalBuilder({goals,agents,saved}:{
  goals:Goal[]
  agents:string[]
  saved:()=>void
}) {
  const [draft,set] = useState(blank)
  const [review,show] = useState(false)
  const [busy,lock] = useState(false)
  const [notice,tell] = useState('')
  const [previous,remember] = useState<Draft>()
  const [source,select] = useState('')
  const [preset,choose] = useState('0')
  const [complete,finish] = useState(false)
  const sending = useRef(false)
  const top = useRef<HTMLHeadingElement>(null)
  const result = useMemo(() => inspect(draft),[draft])
  const template = useMemo(() => encodeTemplate(draft),[draft])
  const copyable = goals.filter(g => g.plan.length && g.plan.length<=maxSteps && !g.proposed_plan)
  const goal = copyable.find(g => g.id===source)
  function change(patch:Partial<Draft>) {
    set({...draft,...patch})
    tell('')
    finish(false)
  }
  function replace(next:Draft,message:string) {
    remember(draft)
    change(next)
    tell(message)
  }
  async function read(file:File) {
    lock(true)
    try {
      if (file.size>maxFile) throw new Error()
      const next = decodeTemplate(await file.text())
      replace(next,'Template loaded locally. Verify all instructions and supply any missing inputs.')
    } catch {
      tell('Could not read this template. Use a Sentra goal template up to 1 MiB with 1–20 steps.')
    } finally {
      lock(false)
    }
  }
  async function save() {
    if (!result.request || sending.current || !review) return
    sending.current = true
    lock(true)
    try {
      await createGoal(result.request)
      set(blank())
      remember(undefined)
      select('')
      show(false)
      finish(true)
      tell('Goal saved with automatic runs off. Review it in the list below.')
      saved()
    } catch {
      tell('Save unconfirmed. Check the goals list before trying again. Your draft is still here.')
    } finally {
      sending.current = false
      lock(false)
    }
  }
  return <section className="glass-panel gb-panel">
    <h2 className="sn-section" tabIndex={-1} ref={top}>{review?'Review goal':'Build a step-by-step goal'}</h2>
    <p>Saving creates a goal with automatic runs off. Starting execution later may spend model budget.</p>
    {notice && <p role="status">{notice}</p>}
    <fieldset disabled={busy} className="gb-body">
      {!review && <>
        <BusinessPlans goals={goals} agent={draft.agent} load={next => replace(next,
          'Business plan loaded. Choose a compatible agent and verify each JSON input. These inputs take precedence over step instructions.')}/>
        <div className="gb-line">
          <label>Starter plan<select className="sn-input" value={preset} onChange={e => choose(e.target.value)}>
            {templates.map((t,i) => <option key={i} value={i}>{t.title}</option>)}
          </select></label>
          <button className="zf-btn" onClick={() => replace({...blank(),...templates[Number(preset)],agent:draft.agent},
            'Starter loaded. Adapt the steps and choose the intended agent.')}>Use starter</button>
        </div>
        <div className="gb-line">
          <label>Existing plan<select className="sn-input" value={source} onChange={e => select(e.target.value)}>
            <option value="">Choose an established plan</option>
            {copyable.map(g => <option value={g.id} key={g.id}>{g.title} · {g.agent}</option>)}
          </select></label>
          <button className="zf-btn" disabled={!goal} onClick={() => goal && replace(copyGoal(goal),
            'Copied titles and approvals. Step details, inputs, run history and operator bindings were omitted.')}>Copy plan</button>
        </div>
        <div className="gb-line">
          <label>Import local template<input type="file" accept=".json,application/json" onChange={e => {
            const file = e.target.files?.[0]
            e.target.value = ''
            if (file) void read(file)
          }} /></label>
          <button className="zf-btn" onClick={() => replace(blank(),'Started a blank plan.')}>Start over</button>
        </div>
        <div className="gb-line">
          <label>Goal title<input className="sn-input" value={draft.title} onChange={e => change({title:e.target.value})} /></label>
          <label>Agent name<input className="sn-input" list="goal-agents" value={draft.agent} onChange={e => change({agent:e.target.value})} /></label>
          <label>Attempts per step<input className="sn-input" inputMode="numeric" value={draft.attempts}
            onChange={e => change({attempts:e.target.value})} /></label>
        </div>
        <label>Success criteria<textarea className="sn-input" rows={3} value={draft.description}
          onChange={e => change({description:e.target.value})} /></label>
        <p>Steps run in order. Approval occurs after the step runs and before the worker moves on. Explicit JSON replaces the default step input. Keep credentials out of
          instructions and inputs. Each optional input may contain up to 16 KiB of JSON.</p>
        {draft.steps.map((item,index) => <Editor key={index} item={item} index={index} count={draft.steps.length}
          change={patch => change({steps:draft.steps.map((s,i) => i===index?{...s,...patch}:s)})}
          move={action => {
            remember(draft)
            change({steps:rearrange(draft.steps,index,action)})
          }} />)}
        <div className="gb-line">
          <button className="zf-btn" disabled={draft.steps.length>=maxSteps}
            onClick={() => replace({...draft,steps:[...draft.steps,step()]},'Step added.')}>Add step</button>
          <button className="zf-btn" disabled={!previous} onClick={() => {
            if (previous) {change(previous);remember(undefined)}
          }}>Restore before last layout change</button>
        </div>
      </>}
      <div className="gb-summary" aria-live="polite">
        <strong>{draft.steps.length} / 20 steps · {result.approvals} approvals · {result.inputBytes} input bytes</strong>
        {result.sessions!==null && <p>Up to {result.sessions} worker sessions if every step uses its full attempt limit.</p>}
        {!complete && result.errors.map(error => <p key={error}>{error}</p>)}
        {result.warnings.map(w => <p key={w}>{w}</p>)}
        {draft.agent.trim() && !agents.includes(draft.agent.trim()) &&
          <p>Agent unavailable in the visible registry. Verify deployment before running.</p>}
      </div>
      {review && result.request && <>
        <p>Check the complete request below, including supplied inputs. This sends the request to Sentra when you save.</p>
        <pre>{JSON.stringify(result.request,null,2)}</pre>
        <button className="zf-btn" onClick={() => show(false)}>Back to editing</button>
        <button className="zf-btn zf-btn-primary" onClick={save}>Save inactive goal</button>
      </>}
      {!review && <>
        <details>
          <summary>Preview reusable template</summary>
          <p>Unencrypted JSON includes instructions, agent name and approval reasons. Step inputs are omitted.
            Check the preview for sensitive text before downloading.</p>
          <pre>{template}</pre>
          <button className="zf-btn" disabled={!result.request || bytes(template)>maxFile}
            onClick={() => download(template)}>Download goal template</button>
        </details>
        <button className="zf-btn zf-btn-primary" disabled={!result.request} onClick={() => {
          show(true)
          tell('')
          top.current?.focus()
        }}>Review goal</button>
      </>}
    </fieldset>
  </section>
}
