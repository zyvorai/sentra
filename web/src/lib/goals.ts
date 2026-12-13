// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import type { Goal } from '../api/agentGateway'

export type GoalPhase = 'planning' | 'blocked' | 'needs-plan' | 'plan-review' | 'running' | 'done' | 'stopped'

/** Where a goal is, in one word, from its status and plan. Unknown statuses read as running so they are never hidden. */
export function goalPhase(g: Pick<Goal, 'status' | 'plan' | 'proposed_plan' | 'planning_session_id'>): GoalPhase {
  const s = g.status.toLowerCase()
  if (['done', 'completed', 'complete'].includes(s)) return 'done'
  if (['cancelled', 'canceled', 'failed', 'paused', 'rejected', 'stopped'].includes(s)) return 'stopped'
  if (g.proposed_plan?.steps.length) return 'plan-review'
  if (s === 'blocked' || g.plan.some(step => step.status === 'blocked')) return 'blocked'
  if (g.planning_session_id && !g.plan.length) return 'planning'
  if (['proposed', 'plan_proposed', 'awaiting_plan', 'planned'].includes(s)) return g.plan.length ? 'plan-review' : 'needs-plan'
  if (['open', 'new', 'created'].includes(s) && g.plan.length === 0) return 'needs-plan'
  return 'running'
}

/** Finished steps out of all steps, as "2 of 5", or an empty string when there is no plan. */
export function stepProgress(plan: Goal['plan']): string {
  if (plan.length === 0) return ''
  const done = plan.filter((s) => ['done', 'completed', 'complete'].includes((s.status ?? '').toLowerCase())).length
  return `${done} of ${plan.length}`
}

export const PHASE_LABEL: Record<GoalPhase, string> = {
  planning: 'Planner requested',
  blocked: 'Blocked',
  'needs-plan': 'Needs a plan',
  'plan-review': 'Plan to review',
  running: 'In progress',
  done: 'Done',
  stopped: 'Stopped',
}

export function goalMatches(g: Goal, query: string, phase: string) {
  if (phase && goalPhase(g) !== phase) return false
  const steps = g.proposed_plan?.steps ?? g.plan
  return [g.title, g.description, g.agent, ...steps.map(step => step.title)]
    .some(text => text?.toLowerCase().includes(query.trim().toLowerCase()))
}

// A review decision belongs to this exact proposal, including step input.
// Legacy responses may put proposed steps directly in plan.
export function reviewIdentity(g: Goal) {
  return JSON.stringify([g.id, g.agent, g.title, g.description, g.status, g.autorun, g.planning_session_id, g.proposed_plan ?? g.plan])
}

export function assertCurrentReview(previous: Goal, current: Goal) {
  if (goalPhase(current) !== 'plan-review' || reviewIdentity(previous) !== reviewIdentity(current)) {
    throw new Error('The plan changed. Review the refreshed steps before deciding.')
  }
}

export function attemptLimit(value: string) {
  return /^(?:[1-9]|10)$/.test(value) ? Number(value) : null
}
