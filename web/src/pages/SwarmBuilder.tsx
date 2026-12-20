// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useEffect, useReducer, useRef, useState } from 'react'
import { listAgents, type AgentRecord } from '../api/agents'
import { draftHistory, initialHistory, type Action } from '../lib/swarmDraft'
import type { Scenario } from '../lib/swarmScenarios'
import SwarmRehearsal from './SwarmRehearsal'
import SwarmDraftReview from './SwarmDraftReview'
import SwarmImport, { PinReview } from './SwarmImport'
import VerificationEditor from './VerificationEditor'
import DispatchEditor from './DispatchEditor'
import { defaultPolicy } from '../lib/dispatchPreview'
import { dispatchPreset, verifiedPreset, workers, buildTeam, limits, network, permits, preset, recheck, roster, worstCase,
  type Budget, type Draft } from '../lib/swarmBuilder'

function toggle(values: string[], name: string) {
  return values.includes(name) ? values.filter(n => n !== name) : [...values, name]
}

const number = (n: number) => Number.isFinite(n) ? n : ''

function Editor() {
  const [tests, update] = useState<Scenario[]>([])
  const [inventory, store] = useState<AgentRecord[]>([])
  const [history, dispatch] = useReducer(draftHistory, initialHistory)
  const { draft, baseline } = history.present
  const [generation, reset] = useState(0)
  const [filter, search] = useState('')
  const [busy, lock] = useState(false)
  const [notice, tell] = useState('')
  const [error, warn] = useState('')
  const active = useRef(true)
  const pending = useRef(false)
  useEffect(() => {
    active.current = true
    return () => { active.current = false }
  }, [])
  const { members, leader, edges, budget } = draft
  const { errors, warnings, config } = buildTeam(draft, inventory)
  const reviewers = members.filter(m => m !== leader)
  const forecast = worstCase(draft)
  const bidders = workers(draft)
  const canSize = Object.values(forecast).every(Number.isInteger) &&
    (!draft.verification || (draft.verification.reviewers.length > 0 && draft.verification.revisions >= 0 &&
      draft.verification.revisions <= 5 && bidders.length >= 2))
  function act(action: Action) {
    if (action.type === 'reset') update([])
    if (action.type !== 'edit') {
      search('')
      reset(n => n + 1)
    }
    dispatch(action)
    warn('')
    tell('')
  }
  function edit(next: Draft) {
    act({ type: 'edit', draft: next })
  }
  function replace(next: Draft) {
    act({ type: 'replace', draft: next })
  }
  async function read(download: boolean) {
    if (pending.current) return
    pending.current = true
    lock(true)
    warn('')
    tell('')
    try {
      const { items } = await listAgents()
      if (!active.current) return
      if (!Array.isArray(items)) throw new Error()
      if (!download) {
        store(items)
        tell(items.length + ' deployments loaded. Check the selected versions before exporting.')
        return
      }
      const json = recheck(draft, inventory, items)
      const link = document.createElement('a')
      link.href = URL.createObjectURL(new Blob([json], { type: 'application/json' }))
      link.download = 'team.json'
      link.click()
      setTimeout(() => URL.revokeObjectURL(link.href), 2000)
      tell('Download requested. Verify the deployment digests against your approved builds.')
    } catch {
      if (active.current) warn(download ? 'Cannot confirm the reviewed configuration. Refresh deployments and check for changes.' :
        'Deployment list unavailable. Check access and retry.')
    } finally {
      pending.current = false
      if (active.current) lock(false)
    }
  }

  return <fieldset className="min-w-0 space-y-4" disabled={busy}>
    <p>Build a Python SDK team from deployed agents. Exporting reads the inventory again.
      It creates no sessions and makes no permission changes.</p>
    <SwarmImport key={generation} inventory={inventory} apply={replace}/>
    <PinReview inventory={inventory} draft={draft} change={edit}/>
    <div className="flex flex-wrap gap-2">
      <button className="zf-btn zf-btn-primary" onClick={() => read(false)}>Load or refresh deployments</button>
      <button className="zf-btn zf-btn-ghost" onClick={() => replace(preset(false))}>Cutover team</button>
      <button className="zf-btn zf-btn-ghost" onClick={() => replace(preset(true))}>Canary council</button>
      <button className="zf-btn zf-btn-ghost" onClick={() => replace(dispatchPreset())}>Transfer dispatch</button>
      <button className="zf-btn zf-btn-ghost" onClick={() => replace(verifiedPreset())}>Verified transfer</button>
      <button className="zf-btn zf-btn-ghost" onClick={() => act({ type: 'reset' })}>Reset team and clear history</button>
    </div>
    <SwarmDraftReview baseline={baseline} draft={draft} canUndo={!!history.past.length}
      canRedo={!!history.future.length} act={act}/>
    <p className="sn-table-sub">Presets replace the draft with the example pack names. Deploy compatible guests before use.</p>
    <div className="grid gap-4 lg:grid-cols-2">
      <section className="space-y-2">
        <h3 className="font-semibold">Participants · {members.length} / 16</h3>
        <input className="sn-input w-full" type="search" aria-label="Find deployments" placeholder="Filter by name or role"
          value={filter} onChange={e => search(e.target.value)}/>
        <div className="max-h-56 overflow-auto space-y-2">
          {inventory.filter(a => [a.name, a.manifest?.role].join(' ').toLowerCase().includes(filter.toLowerCase()))
            .map((a, i) => <label className="block" key={a.name + ':' + i}>
              <input type="checkbox" checked={members.includes(a.name)} disabled={members.length >= 16 && !members.includes(a.name)}
                onChange={() => edit(roster(draft, toggle(members, a.name)))}/>
              {' '}{a.name} · {a.version} · {a.manifest?.role ?? 'Agent'}
            </label>)}
        </div>
        {members.filter(m => !inventory.some(a => a.name === m)).map(m => <button key={m} className="zf-btn zf-btn-ghost"
          onClick={() => edit(roster(draft, toggle(members, m)))}>Remove unavailable {m}</button>)}
      </section>
      <section className="space-y-3">
        <label className="block">Leader <select className="sn-select" value={leader}
          onChange={e => edit(roster(draft, members, e.target.value))}>
          {!members.length && <option value="">Select participants</option>}
          {members.map(m => <option key={m}>{m}</option>)}
        </select></label>
        <label className="block">Coordination <select className="sn-select"
          value={draft.council ? 'council' : draft.dispatch ? 'dispatch' : 'swarm'}
          onChange={e => edit({ ...draft, council: e.target.value === 'council',
            verification: undefined, dispatch: e.target.value === 'dispatch' ? { ...defaultPolicy } : undefined })}>
          <option value="swarm">Conversation</option>
          <option value="council">Independent voting</option>
          <option value="dispatch">Specialist dispatch</option>
        </select></label>
        {draft.dispatch && <>
          <VerificationEditor key={JSON.stringify([generation, leader, members])} peers={reviewers} policy={draft.verification}
            change={verification => edit({ ...draft, verification })}/>
          <DispatchEditor key={JSON.stringify([generation, leader, bidders])}
            workers={bidders} policy={draft.dispatch} change={dispatch => edit({ ...draft, dispatch })}/>
        </>}
        {draft.council && <>
          <p>Changing membership or leader resets quorum to unanimity.</p>
          <label className="block">Support required <input type="number" className="sn-input" min={Math.floor(reviewers.length / 2) + 1}
            max={reviewers.length} value={number(draft.quorum)} onChange={e => edit({ ...draft, quorum: e.target.valueAsNumber })}/></label>
          <label className="block">Revision limit <input type="number" className="sn-input" min={0} max={5}
            value={number(draft.revisions)} onChange={e => edit({ ...draft, revisions: e.target.valueAsNumber })}/></label>
          <h3 className="font-semibold">Mandatory supporters</h3>
          {reviewers.map(m => <label className="block" key={m}>
            <input type="checkbox" checked={draft.required.includes(m)}
              onChange={() => edit({ ...draft, required: toggle(draft.required, m) })}/> {m}
          </label>)}
        </>}
      </section>
    </div>
    {members.length > 1 && <section className="space-y-2">
      <h3 className="font-semibold">Message routes · {edges.length}</h3>
      <p>Each row sends to the checked recipients. The builder requires a path in both directions with the leader.
        Revised proposals carry feedback across the entire panel.</p>
      <div className="flex flex-wrap gap-2">
        <button className="zf-btn zf-btn-ghost" onClick={() => edit({ ...draft, edges: network(members, leader, false) })}>Leader and peers only</button>
        <button className="zf-btn zf-btn-ghost" onClick={() => edit({ ...draft, edges: network(members, leader, true) })}>All peer pairs</button>
        <button className="zf-btn zf-btn-ghost" onClick={() => edit({ ...draft, edges: [] })}>Clear routes</button>
      </div>
      <div className="sn-table-wrap overflow-auto max-h-80">
        <table className="sn-table">
          <thead><tr><th>Sender ↓ / recipient →</th>{members.map(m => <th key={m}>{m}</th>)}</tr></thead>
          <tbody>{members.map(from => <tr key={from}>
            <th scope="row">{from}</th>
            {members.map(to => {
              const edge = from + ':' + to
              const allowed = permits(inventory.find(a => a.name === from), to)
              return <td key={to}>{from === to ? '—' : <>
                <input type="checkbox" aria-label={from + ' to ' + to} checked={edges.includes(edge)}
                  disabled={!allowed && !edges.includes(edge)} onChange={() => edit({ ...draft, edges: toggle(edges, edge) })}/>
                {!allowed && ' blocked'}
              </>}</td>
            })}
          </tr>)}</tbody>
        </table>
      </div>
    </section>}
    <section className="space-y-3">
      <h3 className="font-semibold">Execution limits</h3>
      <div className="grid gap-3 md:grid-cols-3">
        {(Object.keys(limits) as (keyof Budget)[]).map(k => <label key={k}>{limits[k][0]}
          <input type="number" className="sn-input block w-full" min={1} max={limits[k][1]} value={number(budget[k])}
            onChange={e => edit({ ...draft, budget: { ...budget, [k]: e.target.valueAsNumber } })}/>
        </label>)}
      </div>
      {canSize && reviewers.length >= 2 && (draft.dispatch || (draft.council && Number.isInteger(draft.revisions)
        && draft.revisions >= 0 && draft.revisions <= 5)) &&
        <button className="zf-btn zf-btn-ghost" onClick={() => edit({ ...draft, budget: { ...budget, ...forecast } })}>
          Size for {forecast.max_rounds} rounds · {forecast.max_sessions} sessions · {forecast.max_messages} messages
        </button>}
    </section>
    {!draft.council && !draft.dispatch && members.length > 1 &&
      <SwarmRehearsal key={JSON.stringify([generation, leader, members])} draft={draft} ready={!!config} suite={{ tests, update }}/>}
    {!!errors.length && <div className="max-h-44 overflow-auto"><h3 className="font-semibold">Resolve before export</h3>
      {errors.map((message, i) => <p key={i}>{message}</p>)}</div>}
    {warnings.map(w => <p key={w}>{w}</p>)}
    {config && <>
      <details><summary className="cursor-pointer">Review team.json and deployment pins</summary>
        <pre className="whitespace-pre-wrap break-all text-xs">{JSON.stringify(config, null, 2)}</pre>
      </details>
      <button className="zf-btn zf-btn-primary" onClick={() => read(true)}>Recheck and download team.json</button>
      <p>From the configured CLI, verify the team without starting sessions.</p>
      <code>sentra-swarm team.json --check</code>
    </>}
    {busy && <p role="status">Checking inventory…</p>}
    {notice && <p role="status">{notice}</p>}
    {error && <p role="alert">{error}</p>}
  </fieldset>
}

export default function SwarmBuilder() {
  const [open, expand] = useState(false)
  return <section className="glass-panel p-4 space-y-3">
    <button className="zf-btn zf-btn-ghost" aria-expanded={open} onClick={() => expand(!open)}>
      {open ? 'Close and discard draft' : 'Build a swarm team'}
    </button>
    {open && <Editor/>}
  </section>
}
