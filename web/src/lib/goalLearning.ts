// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import type { Goal } from '../api/agentGateway'
import type { Playbook } from './businessPlans'

type Outcome = {
  created: number
  lesson: string
  failed: number
  retried: number[]
}

type Group = { owner: string; agent: string; limit: number; runs: Outcome[] }

// Compare established worker outcomes only. A pending approval, a refusal
// or a skipped step is not an execution failure or a successful completion.
function outcome(goal: Goal, book: Playbook): Outcome | undefined {
  const created = Date.parse(goal.created_at ?? '')
  if (!Number.isFinite(created) || goal.proposed_plan || goal.plan.length !== book.tasks.length ||
      !['blocked', 'done'].includes(goal.status)) return
  const retried: number[] = []
  let failed = 0
  let lesson = ''
  for (const [i, step] of goal.plan.entries()) {
    const input = step.input
    if (!input || typeof input !== 'object' || !('task' in input) || input.task !== book.tasks[i] ||
        !!step.requires_approval !== (i === book.tasks.length - 1)) return
    const text = 'reviewed_lesson' in input ? input.reviewed_lesson : ''
    if (typeof text !== 'string' || (i && lesson !== text.trim())) return
    lesson = text.trim()
    const attempts = step.attempts ?? 0
    if (!Number.isInteger(attempts) || attempts < 0 || attempts > goal.max_attempts!) return
    if (failed) {
      if (step.status !== 'pending' || attempts) return
      continue
    }
    if (!attempts) return
    if (attempts > 1) retried.push(i + 1)
    if (step.status === 'blocked' && step.blocked_on === 'failure') failed = i + 1
    else if (step.status !== 'done') return
  }
  if (!!failed !== (goal.status === 'blocked')) return
  return { created, lesson, failed, retried }
}

function counts(runs: Outcome[]) {
  return {
    total: runs.length,
    completed: runs.filter(r => !r.failed).length,
    retried: runs.filter(r => r.retried.length > 0).length,
  }
}

function comparison(runs: Outcome[], text: string) {
  if (!text) return
  const withLesson = runs.filter(r => r.lesson === text)
  if (!withLesson.length) return
  const first = withLesson.reduce((start, r) => Math.min(start, r.created), Infinity)
  const before = runs.filter(r => !r.lesson && r.created < first)
  const baseline = counts(before)
  const observed = counts(withLesson)
  // Show the raw counts even for very small groups. Only summarize a
  // difference when each side has at least three observations.
  const delta = baseline.total >= 3 && observed.total >= 3
    ? Math.round(100 * (observed.completed / observed.total - baseline.completed / baseline.total))
    : null
  return { baseline, observed, delta }
}

function analyze(group: Group, book: Playbook, lesson: string) {
  const { owner, agent, limit, runs } = group
  const patterns = book.tasks.flatMap((task, index) => {
    const step = index + 1
    const failures = runs.filter(r => r.failed === step).length
    const recovered = runs.filter(r => r.failed !== step && r.retried.includes(step)).length
    if (failures + recovered < 2) return []
    const reached = runs.filter(r => !r.failed || r.failed >= step).length
    const suggestion = 'Before step ' + step + ' (' + task.split('.')[0] + '), ' +
      (failures >= 2
        ? 'check that all required sources are available. List missing evidence and ask for clarification before proceeding.'
        : 'check whether earlier attempts produced usable results. Reuse verified work and avoid repeating side effects.')
    return [{ step, reached, failures, recovered, suggestion }]
  })
  return { owner, agent, limit, ...counts(runs), patterns, comparison: comparison(runs, lesson.trim()) }
}

export function goalLearning(goals: Goal[], book: Playbook, lesson: string) {
  const groups = new Map<string, Group>()
  const seen = new Set<string>()
  for (const goal of goals) {
    const limit = goal.max_attempts
    if (!goal.id || !goal.agent || !limit || !Number.isInteger(limit) || limit < 1 || limit > 10) continue
    const run = outcome(goal, book)
    if (!run) continue
    const owner = goal.user_id ?? ''
    const id = JSON.stringify([owner, goal.id])
    if (seen.has(id)) continue
    seen.add(id)
    const key = JSON.stringify([owner, goal.agent, limit])
    const group = groups.get(key) ?? { owner, agent: goal.agent, limit, runs: [] }
    group.runs.push(run)
    groups.set(key, group)
  }
  return Array.from(groups.values(), group => analyze(group, book, lesson))
    .sort((a, b) => b.patterns.length - a.patterns.length || b.total - a.total)
}
