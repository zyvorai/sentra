// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useState } from 'react'
import SwarmScenarios, { type Suite } from './SwarmScenarios'
import type { Draft } from '../lib/swarmBuilder'
import { cutoverSteps, emptyStep, missingRoutes, rehearse, rehearsalCounts, type Step } from '../lib/swarmRehearsal'

export default function SwarmRehearsal({ draft, ready, suite }: { draft: Draft; ready: boolean; suite: Suite }) {
  const [steps, store] = useState<Step[]>([])
  const [step, edit] = useState<Step>(emptyStep)
  const run = rehearse(draft, steps)
  const frame = run.frames.at(-1)
  const edges = new Set(draft.edges)
  const preview = rehearse(draft, [...steps, step])
  const projected = preview.frames.at(-1)
  const canEdit = frame && !run.finished && !run.errors.length
  const canAdvance = canEdit && !preview.errors.length
  const example = draft.leader === 'swarm-lead' && ['swarm-copy', 'swarm-gate'].every(n => draft.members.includes(n))
  function replace(next: Step[]) {
    store(next)
    edit(emptyStep)
  }
  function back() {
    const index = run.errors.length ? Math.max(0, run.frames.length - 1) : steps.length - 1
    edit(steps[index] ?? emptyStep)
    store(steps.slice(0, index))
  }
  function count(from: string, to: string, value: number) {
    const messages = step.messages.filter(m => m.from !== from || m.to !== to)
    if (value !== 0) messages.push({ from, to, count: value })
    edit({ ...step, messages })
  }
  return <details className="space-y-3">
    <summary className="cursor-pointer">Rehearse message routes</summary>
    <p>Simulate one round at a time using draft permissions. No agents run and no message text is needed.
      Each recipient uses one session per round, even with multiple senders.</p>
    {!ready && <p role="status">Draft only. Resolve deployment and configuration checks before export.</p>}
    <div className="flex flex-wrap gap-2">
      {example && <button className="zf-btn zf-btn-ghost" onClick={() => replace(cutoverSteps())}>Try cutover exchange</button>}
      <button className="zf-btn zf-btn-ghost" disabled={!steps.length} onClick={back}>Edit previous round</button>
      <button className="zf-btn zf-btn-ghost" onClick={() => replace([])}>Restart rehearsal</button>
    </div>
    {!!run.frames.length && <div className="sn-table-wrap overflow-auto">
      <table className="sn-table">
        <thead><tr><th>Round</th><th>Active agents</th><th>Total sessions</th><th>Peer messages so far</th></tr></thead>
        <tbody>{run.frames.map(({ turns, usage }) => <tr key={usage.rounds}>
          <th scope="row">{usage.rounds}</th><td>{turns.map(t => t.agent).join(', ')}</td>
          <td>{usage.sessions} / {draft.budget.max_sessions}</td><td>{usage.messages} / {draft.budget.max_messages}</td>
        </tr>)}</tbody>
      </table>
    </div>}
    {run.errors.map(error => <p role="alert" key={error}>{error}</p>)}
    {run.finished && <p role="status">Leader finished within the draft routing and workload limits.</p>}
    {canEdit && <>
      <h4 className="font-semibold">Plan round {frame.usage.rounds} of {draft.budget.max_rounds}</h4>
      {frame.turns.some(t => t.agent === draft.leader) && <label className="block">
        <input type="checkbox" checked={step.finish} onChange={e => edit({ ...step, finish: e.target.checked })}/>
        {' '}Finish with a leader answer and no outgoing messages
      </label>}
      {frame.turns.map(turn => <fieldset className="min-w-0 space-y-2" key={turn.agent}>
        <legend className="font-semibold break-all">{turn.agent} · {turn.received} received</legend>
        <p className="break-all">Origins · {turn.origins.join(', ')} · Saved origins · {turn.remembered.join(', ') || 'None'}</p>
        <label><input type="checkbox" checked={step.retain.includes(turn.agent)} onChange={e => edit({ ...step,
          retain: e.target.checked ? [...step.retain, turn.agent] : step.retain.filter(n => n !== turn.agent) })}/>
          {' '}Keep state for the next turn</label>
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {draft.members.filter(n => n !== turn.agent).map(to => {
            const blocked = missingRoutes(edges, turn, to)
            const value = step.messages.find(m => m.from === turn.agent && m.to === to)?.count ?? 0
            return <label className="break-all" key={to}>{turn.agent} → {to}
              <input type="number" min={0} max={16} className="sn-input w-full block"
                value={Number.isFinite(value) ? value : ''} onChange={e => count(turn.agent, to, e.target.valueAsNumber)}/>
              {!!blocked.length && <span className="sn-table-sub">Missing permission from {blocked.join(', ')}</span>}
            </label>
          })}
        </div>
      </fieldset>)}
      <div aria-live="polite">
        {preview.errors.map(error => <p key={error}>{error}</p>)}
        {canAdvance && !step.finish && projected && <p>Next recipients · {projected.turns.map(t => t.agent).join(', ')}
          {' '}· {projected.usage.sessions} total sessions · {projected.usage.messages} total messages</p>}
      </div>
      <button className="zf-btn zf-btn-primary" disabled={!canAdvance} onClick={() => replace([...steps, step])}>
        {step.finish ? 'Finish rehearsal' : 'Advance round'}
      </button>
    </>}
    <SwarmScenarios draft={draft} suite={suite} steps={run.finished || run.errors.length ? steps : [...steps, step]}
      load={test => {
        if (test.deniedBy.length) {
          store(test.steps.slice(0, -1))
          edit(test.steps.at(-1)!)
        } else replace(test.steps)
      }}/>
    <a className="zf-btn zf-btn-ghost" download="rehearsal-counts.json"
      href={'data:application/json;charset=utf-8,' + encodeURIComponent(JSON.stringify(rehearsalCounts(run)))}>
      Export recorded round counts
    </a>
  </details>
}
