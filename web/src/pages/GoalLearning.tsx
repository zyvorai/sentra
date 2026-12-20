// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useMemo, useState } from 'react'
import type { Goal } from '../api/agentGateway'
import type { Playbook } from '../lib/businessPlans'
import { goalLearning } from '../lib/goalLearning'

type Report = ReturnType<typeof goalLearning>[number]

function Comparison({ data }: { data: NonNullable<Report['comparison']> }) {
  const { baseline, observed, delta } = data
  return <div className="gb-summary">
    <strong>Goals with the previewed lesson</strong>
    <p>Earlier without a lesson · {baseline.completed}/{baseline.total} completed · {baseline.retried} retried</p>
    <p>With this exact lesson · {observed.completed}/{observed.total} completed · {observed.retried} retried</p>
    <p>{delta === null ? 'Need at least three goals on each side to show a difference.' :
      'Completion rate change · ' + (delta > 0 ? '+' : '') + delta + ' percentage points'}</p>
    <p>Ordered by goal creation. Briefs and deployments can differ. This comparison cannot establish cause.</p>
  </div>
}

export default function GoalLearning({ goals, book, lesson, propose }: {
  goals: Goal[]
  book: Playbook
  lesson: string
  propose: (text: string) => void
}) {
  const groups = useMemo(() => goalLearning(goals, book, lesson), [goals, book, lesson])
  const [selected, choose] = useState('')
  const key = (g: Report) => JSON.stringify([g.owner, g.agent, g.limit])
  const current = groups.find(g => key(g) === selected) ?? groups[0]
  return <details className="gb-step">
    <summary>Recurring problems and lesson outcomes · {groups.length} groups</summary>
    <p>Uses the loaded sample (up to 100 goals by default). Includes worker goals with matching tasks and approvals. Includes completed goals and execution failures.
      Pending decisions, rejected approvals and cancelled goals are excluded.</p>
    {!current ? <p>No matching outcomes yet.</p> : <>
      <label>Agent, owner and attempt limit<select className="sn-input" value={key(current)} onChange={e => choose(e.target.value)}>
        {groups.map(g => <option key={key(g)} value={key(g)}>{g.agent} · {g.owner || 'Unassigned'} · {g.limit} per step</option>)}
      </select></label>
      <p>{current.completed}/{current.total} completed · {current.retried} goals with retries</p>
      {!current.patterns.length && <p>No step has repeated problems yet.</p>}
      {current.patterns.map(p => <div className="gb-summary" key={p.step}>
        <strong>Step {p.step} · {p.reached} goals reached this step</strong>
        <p>{p.failures} blocked by failure · {p.recovered} completed this step after retrying</p>
        <p>{p.suggestion}</p>
        <button type="button" className="zf-btn" onClick={() => propose(p.suggestion)}>Review step {p.step} lesson</button>
      </div>)}
      {current.comparison ? <Comparison data={current.comparison}/> :
        <p>{lesson ? 'No matching goals used this exact lesson.' : 'Preview a personal lesson below to compare outcomes.'}</p>}
    </>}
  </details>
}
