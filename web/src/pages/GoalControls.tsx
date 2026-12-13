// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useEffect, useState } from 'react'
import { Link } from 'react-router'
import {
  acceptGoalPlan, getGoal, patchGoal, planGoal, rejectGoalPlan, type Goal, type GoalStep,
} from '../api/agentGateway'
import { assertCurrentReview, attemptLimit, goalPhase, reviewIdentity } from '../lib/goals'
import '../styles/goalControls.css'

type Action = (label: string, fn: () => Promise<unknown>) => Promise<void>
type Props = { goal: Goal; busy: boolean; act: Action }

function RunLink({ id }: { id: string }) {
  return <Link className="auth-link" to={'/app/runs/' + encodeURIComponent(id)}>View run</Link>
}

function Step({ step }: { step: GoalStep }) {
  return <li>
    <strong>{step.title}</strong> {step.status && <span> · {step.status}</span>}
    {step.detail && <p>{step.detail}</p>}
    {step.requires_approval && <p>Approval required {step.approval_reason && '· ' + step.approval_reason}</p>}
    {step.blocked_on && <p>Blocked on {step.blocked_on}
      {step.blocked_on === 'approval' && <Link className="auth-link" to="/app/approvals"> Review approvals</Link>}</p>}
    {step.last_error && <p className="sn-trig-err">{step.last_error}</p>}
    {!!step.attempts && <p>Attempts · {step.attempts}</p>}
    {step.next_attempt_at && <p>Next attempt · {new Date(step.next_attempt_at).toLocaleString()}</p>}
    {step.session_id && <RunLink id={step.session_id} />}
    {step.input != null && <details><summary>Step input</summary><pre>{JSON.stringify(step.input, null, 2)}</pre></details>}
  </li>
}

function Decision({ goal, busy, act }: Props) {
  const [confirmed, check] = useState(false)
  const proposal = goal.proposed_plan
  const tainted = !!proposal?.tainted

  function decide(accept: boolean) {
    if (accept && tainted && !confirmed) return
    if (accept && goal.autorun && !window.confirm('Approving this plan can start automatic runs and spend model budget. Continue?')) return
    void act('Could not record plan decision', async () => {
      assertCurrentReview(goal, await getGoal(goal.id))
      return accept ? acceptGoalPlan(goal.id, tainted && confirmed) : rejectGoalPlan(goal.id)
    })
  }
  return <section className="gc-decision">
    {proposal && <p>Proposed {new Date(proposal.proposed_at).toLocaleString()} · <RunLink id={proposal.session_id} /></p>}
    <p>{goal.autorun ? 'Automatic execution is on. Approval can start work.' : 'Automatic execution is off. Start it separately after approval.'}</p>
    {tainted && <>
      <p role="alert">The planner read untrusted content. Check all instructions and step inputs before approval.</p>
      <label><input type="checkbox" checked={confirmed} onChange={e => check(e.target.checked)} /> I reviewed the untrusted proposal and its inputs.</label>
    </>}
    <div className="sn-goal-actions">
      <button className="zf-btn" disabled={busy} onClick={() => decide(false)}>Reject plan</button>
      <button className="zf-btn zf-btn-primary" disabled={busy || (tainted && !confirmed)} onClick={() => decide(true)}>Approve plan</button>
    </div>
  </section>
}

function Attempts({ goal, act, busy }: Props) {
  const [value, edit] = useState(String(goal.max_attempts ?? 3))
  const n = attemptLimit(value)
  return <div className="sn-goal-actions">
    <label>Attempts per step <input type="number" min="1" max="10" value={value} onChange={e => edit(e.target.value)} /></label>
    <button className="zf-btn zf-btn-sm" disabled={busy || !n || n === goal.max_attempts}
      onClick={() => n && void act('Could not update attempts', () => patchGoal(goal.id, { max_attempts: n }))}>Save limit</button>
  </div>
}

export default function GoalControls(props: Props) {
  const { goal: g, act, busy } = props
  const [planner, choose] = useState('')
  const phase = goalPhase(g)
  const steps = g.proposed_plan?.steps ?? g.plan
  const closed = phase === 'done' || phase === 'stopped'
  const planning = phase === 'planning' || phase === 'needs-plan'
  const review = phase === 'plan-review'
  const [revision, reset] = useState(0)
  useEffect(() => {
    if (!review) return
    // Reset acknowledgement if this card stops being visible during navigation.
    const clear = () => { if (document.hidden) reset(n => n + 1) }
    document.addEventListener('visibilitychange', clear)
    return () => document.removeEventListener('visibilitychange', clear)
  }, [review])

  function automatic() {
    if (!g.autorun && !window.confirm('Start automatic execution for ' + g.title + '? Sessions may spend model budget.')) return
    void act('Could not update automatic execution', () => patchGoal(g.id, { autorun: !g.autorun }))
  }
  return <div className="gc-panel">
    {g.description && <p>{g.description}</p>}
    {g.planning_session_id && <p>Planning session · <RunLink id={g.planning_session_id} /></p>}
    {steps.length > 0 && <ol className="sn-goal-plan">{steps.map((step,i) => <Step step={step} key={step.id ?? i} />)}</ol>}
    {review && <Decision key={reviewIdentity(g) + revision} {...props} />}
    {planning && <div className="sn-goal-actions">
      <label>Planner agent <input list="goal-agents" placeholder="Server default" value={planner} onChange={e => choose(e.target.value)} /></label>
      <button className="zf-btn" disabled={busy} onClick={() => {
        if (window.confirm('Start a planning session? This may spend model budget.')) {
          void act('Could not ask for a plan', () => planGoal(g.id, planner.trim()))
        }
      }}>{phase === 'planning' ? 'Retry after planner finishes' : 'Ask for a plan'}</button>
    </div>}
    {!closed && <>
      <Attempts key={g.max_attempts} {...props} />
      <div className="sn-goal-actions">
        {(g.autorun || (!review && phase === 'running' && g.plan.length > 0 && ['open','active'].includes(g.status))) &&
          <button className="zf-btn" disabled={busy} onClick={automatic}>{g.autorun ? 'Pause automatic runs' : 'Start automatic runs'}</button>}
        <button className="zf-btn" disabled={busy} onClick={() => {
          if (window.confirm('Cancel this goal? Already started sessions may continue.')) {
            void act('Could not cancel goal', () => patchGoal(g.id, { status: 'cancelled', autorun: false }))
          }
        }}>Cancel goal</button>
      </div>
    </>}
  </div>
}
