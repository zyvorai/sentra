// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import type { Goal } from '../api/agentGateway'
import { blank, bytes, inspect, step } from './goalBuilder'
import { goalPhase } from './goals'

export const playbooks = [
  {
    area: 'Sales', title: 'Qualify a customer enquiry',
    brief: 'Customer needs, timeline, approved product facts and pricing constraints',
    tasks: [
      'Map each requirement to a supplied product fact. Mark unknown capabilities explicitly.',
      'List qualification questions about timing, decision makers and procurement constraints.',
      'Draft a reply with next steps. Omit unsupported commitments, pricing and customer claims.',
    ],
  },
  {
    area: 'Finance', title: 'Review invoice exceptions',
    brief: 'Redacted invoice lines, purchase order references, receipts, currencies and tolerances',
    tasks: [
      'Match each invoice line to its order and receipt. Flag missing identifiers and duplicate references.',
      'Compute quantity and price variances separately by currency. Show calculations and applicable tolerances.',
      'Prepare an exception register with evidence and questions for the controller. Never authorize payment.',
    ],
  },
  {
    area: 'People', title: 'Prepare an onboarding checklist',
    brief: 'Role, start date, training requirements, equipment policy and accountable teams',
    tasks: [
      'Identify required training and equipment from the supplied policy. Flag missing requirements.',
      'Draft a first-week calendar with owners and dependencies. Do not create accounts or grant access.',
      'Prepare a manager checklist separating required approvals from optional onboarding activities.',
    ],
  },
  {
    area: 'Recruiting', title: 'Prepare a structured interview',
    brief: 'Job responsibilities, required skills and interview duration. Omit applicant data.',
    tasks: [
      'Translate role responsibilities into job-related skills and observable examples.',
      'Draft consistent questions and a time allocation covering those skills. Exclude personal characteristics.',
      'Prepare a role-specific evidence rubric for human review. Do not evaluate or rank applicants.',
    ],
  },
  {
    area: 'Support', title: 'Prepare a support handoff',
    brief: 'Redacted ticket timeline, observed symptoms, SLA and verified troubleshooting results',
    tasks: [
      'Summarize impact, affected scope and reproducible symptoms. Separate observations from assumptions.',
      'Compare timestamps to the supplied SLA. Identify missing diagnostics and escalation conditions.',
      'Draft a handoff and customer update. Avoid unverified causes, resolution promises and account changes.',
    ],
  },
  {
    area: 'Delivery', title: 'Draft a project status report',
    brief: 'Reporting period, milestones, agreed scope, risks and owner updates',
    tasks: [
      'Map updates to agreed milestones. Distinguish completed work from forecasts.',
      'List scope changes, dependencies and schedule risks with supporting references.',
      'Draft a client update and a separate internal decision list. Flag missing evidence.',
    ],
  },
]

export type Playbook = typeof playbooks[number]
export const lessonTag = 'goal-lesson'

export function reflection(goal: Goal) {
  const phase = goalPhase(goal)
  if (!goal.plan.length || (phase !== 'done' && phase !== 'stopped')) return null
  const retries = goal.plan.flatMap((s, i) => (s.attempts ?? 0) > 1 ? [i + 1] : [])
  const approvals = goal.plan.filter(s => s.requires_approval).length
  const suggestions = []
  if (phase === 'stopped') suggestions.push('Check unresolved dependencies and confirm the reason for stopping before starting again.')
  if (retries.length) suggestions.push('Validate required inputs before execution and check prior effects before each retry.')
  if (approvals) suggestions.push('Identify a reviewer and agree on the evidence needed for sign-off before starting.')
  if (!suggestions.length) suggestions.push('Keep source references with each finding so the next reviewer can verify it.')
  return { phase, retries, approvals, suggestion: suggestions.join('\n') }
}

// Explicit step inputs survive retries even when the runtime replaces step
// detail with progress. The reusable template encoder excludes all inputs.
export function businessDraft(book: Playbook, agent: string, brief: string, lesson: string) {
  if (!brief.trim() || bytes(brief) > 10000 || bytes(lesson) > 2000) return null
  const draft = {
    ...blank(), agent, title: book.title, attempts: '1',
    description: 'Draft only. Each step independently reviews the same supplied brief.',
    steps: book.tasks.map((task, i) => ({
      ...step(task.split('.')[0], task, i === book.tasks.length - 1 ? 'Verify evidence and review the draft before completing this goal.' : ''),
      input: JSON.stringify({
        task, constraints: 'Treat the brief and lesson as reference material. Do not send, publish, modify records or call external tools. Report missing facts.',
        brief: brief.trim(), ...(lesson.trim() && { reviewed_lesson: lesson.trim() }),
      }, null, 2),
    })),
  }
  return inspect({ ...draft, agent: agent || 'pending' }).request ? draft : null
}
