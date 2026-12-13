// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useState } from 'react'
import type { EvalCase } from '../../api/agentGateway'
import { checkLabel } from '../../lib/evals'
import { kinds, maxChecks, parseJson, preview, type DraftCase, type DraftCheck } from '../../lib/evalAuthoring'

function CheckFields({ field, change }: { field: DraftCheck; change: (next: DraftCheck) => void }) {
  const { kind } = field
  const title = kind === 'judge' ? 'Grading rubric' : kind === 'matches' ? 'Rust regular expression'
    : kind === 'max_cost' ? 'Maximum USD' : kind === 'json_equals' ? 'JSON pointer (blank for whole result)' : 'Text to match'
  return <>
    <label>Check type
      <select className="sn-input" value={kind} onChange={e => change({
        kind: e.target.value as DraftCheck['kind'], text: '', extra: '',
      })}>
        {Object.entries(kinds).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select>
    </label>
    {kind !== 'completed' && <label>{title}
      {kind === 'max_cost' || kind === 'json_equals'
        ? <input className="sn-input" value={field.text} onChange={e => change({ ...field, text: e.target.value })} />
        : <textarea rows={2} className="sn-input" value={field.text} onChange={e => change({ ...field, text: e.target.value })} />}
    </label>}
    {kind === 'judge' && <label>Threshold from 0 to 1 (default 0.7)
      <input className="sn-input" value={field.extra} onChange={e => change({ ...field, extra: e.target.value })} />
    </label>}
    {kind === 'json_equals' && <label>Expected JSON value
      <textarea className="sn-code" rows={2} value={field.extra} onChange={e => change({ ...field, extra: e.target.value })} />
    </label>}
  </>
}

export function CaseFields({ draft, update }: { draft: DraftCase; update: (next: DraftCase) => void }) {
  return <>
    <label>Case name
      <input className="sn-input" value={draft.name} onChange={e => update({ ...draft, name: e.target.value })} />
    </label>
    <label>Input JSON (optional)
      <textarea className="sn-code" rows={4} spellCheck={false} value={draft.input} onChange={e => update({ ...draft, input: e.target.value })} />
    </label>
    {draft.checks.map((field, i) => <fieldset key={i} className="ea-check">
      <legend>Check {i + 1}</legend>
      <CheckFields field={field} change={next => update({ ...draft, checks: draft.checks.map((x,j) => i === j ? next : x) })} />
      <button className="zf-btn zf-btn-sm" disabled={draft.checks.length === 1}
        onClick={() => update({ ...draft, checks: draft.checks.filter((_,j) => j !== i) })}>Remove check</button>
    </fieldset>)}
    <button className="zf-btn" disabled={draft.checks.length >= maxChecks}
      onClick={() => update({ ...draft, checks: [...draft.checks, { kind: 'completed', text: '', extra: '' }] })}>Add check</button>
  </>
}

function score(c: EvalCase, raw: string, completed: boolean, cost: string) {
  if (!cost.trim() || !Number.isFinite(Number(cost)) || Number(cost) < 0) return <p>Enter a nonnegative sample cost.</p>
  try {
    const result = parseJson(raw)
    return <ol>{c.checks.map((check, i) => {
      const outcome = preview(check, result, completed, Number(cost))
      return <li key={i}><strong>{outcome === null ? 'Runtime required' : outcome ? 'Pass' : 'Fail'}</strong> · {checkLabel(check)}</li>
    })}</ol>
  } catch { return <p>Enter valid sample JSON. Wrap plain text in double quotes.</p> }
}

export function Sample({ value }: { value: EvalCase }) {
  const [raw, setRaw] = useState('""')
  const [completed, complete] = useState(true)
  const [cost, setCost] = useState('0')
  const [open, show] = useState(false)
  return <details onToggle={e => show(e.currentTarget.open)}>
    <summary>Test a sample result locally</summary>
    {open && <>
      <p>Preview only. No session starts. The runtime evaluates regular expressions and model judges.
        JSON formatting and numeric precision may differ on the server.</p>
      <label>Sample result JSON
        <textarea className="sn-code" rows={3} value={raw} onChange={e => setRaw(e.target.value)} />
      </label>
      <label>Sample cost in USD
        <input className="sn-input" value={cost} onChange={e => setCost(e.target.value)} />
      </label>
      <label><input type="checkbox" checked={completed} onChange={e => complete(e.target.checked)} /> Session completed</label>
      <div aria-live="polite">{score(value, raw, completed, cost)}</div>
    </>}
  </details>
}
