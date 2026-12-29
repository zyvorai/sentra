// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useMemo, useRef, useState } from 'react'
import type { AgentRecord } from '../../api/agents'
import { createEval, updateEval, type EvalSet } from '../../api/agentGateway'
import { useToastContext } from '../../contexts/ToastContext'
import { CASES_TEMPLATE, parseCases } from '../../lib/evals'
import { compileDraft, draftCase, maxCases, maxImport, size, type DraftCase } from '../../lib/evalAuthoring'
import { toastFailure } from '../../utils/toastError'
import { CaseFields, Sample } from './CaseFields'
import '../../styles/evalEditor.css'

interface Props {
  agents: AgentRecord[]
  source: EvalSet | null
  close: (saved: boolean) => void
  /** Replace the source's cases instead of saving a copy. */
  update?: boolean
}

export default function EvalEditor({ agents, source, close, update = false }: Props) {
  const toast = useToastContext()
  const [name, setName] = useState(source ? source.name + (update ? '' : ' copy') : '')
  const [agent, setAgent] = useState(source?.agent ?? '')
  const [raw, setRaw] = useState<string | null>(source ? JSON.stringify(source.cases, null, 2) : null)
  const [drafts, edit] = useState<DraftCase[]>(() => JSON.parse(CASES_TEMPLATE).map(draftCase))
  const [index, select] = useState(0)
  const [busy, setBusy] = useState(false)
  const [notice, warn] = useState('')
  const file = useRef<HTMLInputElement>(null)
  const parsed = useMemo(() => raw === null ? compileDraft(drafts) : parseCases(raw), [raw, drafts])
  const cases = 'cases' in parsed ? parsed.cases : null
  const selected = drafts[index]
  const issue = !name.trim() || size(name.trim()) > 120 ? 'Use an eval name of 1–120 UTF-8 bytes.'
    : !agents.some(a => a.name === agent) ? 'Choose an available agent.' : ''
  const duplicate = cases && new Set(cases.map(c => c.name)).size !== cases.length
  const checks = cases?.flatMap(c => c.checks) ?? []

  function toggle() {
    if (!cases) return
    if (raw === null) setRaw(JSON.stringify(cases, null, 2))
    else {
      const next = cases.map(draftCase)
      const roundTrip = compileDraft(next)
      if ('error' in roundTrip) return warn(roundTrip.error)
      if (cases.some((c, caseIndex) => Object.keys(c).some(k => !['name','input','checks'].includes(k))
        || c.checks.some((check,i) => Object.keys(check).some(k =>
          !Object.hasOwn(roundTrip.cases[caseIndex].checks[i], k))))) {
        return warn('Additional fields cannot be represented in the form. Use JSON mode or remove them.')
      }
      edit(next)
      select(0)
      setRaw(null)
    }
    warn('')
  }

  function add(copy: boolean) {
    const next = copy ? { ...selected, name: selected.name + ' copy' }
      : draftCase({ name: 'Case ' + (drafts.length + 1), checks: [{ kind: 'completed' }] })
    select(drafts.length)
    edit([...drafts, next])
  }

  function move(delta: number) {
    const next = drafts.slice()
    next.splice(index, 1)
    next.splice(index + delta, 0, selected)
    select(index + delta)
    edit(next)
  }

  async function load(input: File) {
    if (input.size > maxImport) return warn('Choose a JSON file up to 2 MiB.')
    setBusy(true)
    try {
      const json = new TextDecoder('utf-8', { fatal: true }).decode(await input.arrayBuffer())
      const result = parseCases(json)
      if ('error' in result) return warn('Import failed. ' + result.error)
      if (!window.confirm('Replace all draft cases with the imported cases?')) return
      setRaw(json)
      warn('')
    } catch { warn('Cannot read the file as UTF-8 JSON.') }
    finally { setBusy(false) }
  }

  function download() {
    if (!cases) return
    const link = document.createElement('a')
    link.href = URL.createObjectURL(new Blob([JSON.stringify(cases, null, 2)], { type: 'application/json' }))
    link.download = 'sentra-eval-cases.json'
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href), 2000)
  }

  async function submit() {
    if (busy || issue || !cases) return
    setBusy(true)
    try {
      if (update && source) await updateEval(source.id, { cases, revision: source.revision ?? 1 })
      else await createEval({ name: name.trim(), agent, cases })
      toast.success('Eval saved')
      close(true)
    } catch (e) { toastFailure(toast, 'Could not save the eval', e) }
    finally { setBusy(false) }
  }

  return <fieldset className="glass-panel ea-editor" disabled={busy}>
    <h2 className="sn-section">{update ? 'Edit cases' : source ? 'Copy eval' : 'New eval'}</h2>
    <p>{update ? 'Save replaces the cases of this eval. Earlier runs no longer count as a baseline or in trends.' : 'Save creates a separate eval with nightly runs off.'} Each run starts one session per case.
      Judge checks can use additional model calls.</p>
    <div className="ea-pair">
      <label>Eval name<input className="sn-input" value={name} disabled={update} onChange={e => setName(e.target.value)} /></label>
      <label>Agent to test<select className="sn-input" value={agent} disabled={update} onChange={e => setAgent(e.target.value)}>
        <option value="">Choose an agent</option>
        {agents.map(a => <option key={a.name} value={a.name}>{a.name}</option>)}
      </select></label>
    </div>
    <div className="ea-actions">
      <button className="zf-btn" disabled={!cases} onClick={toggle}>{raw === null ? 'Edit JSON' : 'Edit in form'}</button>
      <input type="file" hidden ref={file} accept=".json,application/json" onChange={e => {
        const picked = e.target.files?.[0]
        e.target.value = ''
        if (picked) void load(picked)
      }} />
      <button className="zf-btn" onClick={() => file.current?.click()}>Import cases</button>
      <button className="zf-btn" disabled={!cases} onClick={download}>Export cases</button>
    </div>
    <p>Files contain plain text inputs and check definitions. Remove secrets before sharing. Imports accept a UTF-8 JSON array up to 2 MiB.</p>
    {notice && <p role="alert">{notice}</p>}
    {raw !== null ? <label>Cases JSON
      <textarea id="eval-cases" rows={14} spellCheck={false} className="sn-code" value={raw}
        onChange={e => { setRaw(e.target.value); warn('') }} />
    </label> : <>
      <label>Selected case<select className="sn-input" value={index} onChange={e => select(Number(e.target.value))}>
        {drafts.map((d,i) => <option value={i} key={i}>{i + 1}. {d.name}</option>)}
      </select></label>
      <div className="ea-actions">
        <button className="zf-btn" disabled={drafts.length >= maxCases} onClick={() => add(false)}>Add case</button>
        <button className="zf-btn" disabled={drafts.length >= maxCases} onClick={() => add(true)}>Duplicate case</button>
        <button className="zf-btn" disabled={!index} onClick={() => move(-1)}>Move up</button>
        <button className="zf-btn" disabled={index === drafts.length - 1} onClick={() => move(1)}>Move down</button>
        <button className="zf-btn" disabled={drafts.length === 1} onClick={() => {
          if (!window.confirm('Remove this draft case?')) return
          edit(drafts.filter((_, i) => index !== i))
          select(Math.max(0, index - 1))
        }}>Remove case</button>
      </div>
      <CaseFields draft={selected} update={next => edit(drafts.map((d,i) => i === index ? next : d))} />
      {cases && <Sample key={index} value={cases[index]} />}
    </>}
    {cases && <p aria-live="polite">{cases.length} cases · {checks.length} checks · {checks.filter(c => c.kind === 'judge').length} judge checks</p>}
    {duplicate && <p role="alert">Duplicate case names make run comparisons ambiguous. Give each case a distinct name.</p>}
    {'error' in parsed && <p role="alert">{parsed.error}</p>}
    {issue && <p>{issue}</p>}
    <div className="ea-actions">
      <button className="zf-btn zf-btn-primary" disabled={!cases || !!issue} onClick={submit}>Save eval</button>
      <button className="zf-btn" onClick={() => { if (window.confirm('Discard this draft?')) close(false) }}>Discard draft</button>
    </div>
  </fieldset>
}
