// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import type { Goal } from '../api/agentGateway'
import { goalPhase } from './goals'

export const queues = {
  approval:'Awaiting approval', rejected:'Approval refused or expired', failure:'Attempts exhausted',
  blocked:'Other block', due:'Retry time reached', waiting:'Waiting to retry', invalid:'Invalid retry time',
  running:'Step running', pending:'Pending automatic step', manual:'Automatic runs off',
  review:'Plan review', planning:'Planning', empty:'No remaining step', closed:'Closed',
}
export type Queue = keyof typeof queues

export function position(goal:Goal, now:number) {
  const phase = goalPhase(goal)
  const index = goal.plan.findIndex(s => !['done','complete','completed','skipped'].includes(s.status ?? ''))
  const current = goal.plan[index]
  const at = Date.parse(current?.next_attempt_at ?? '')
  function classify():Queue {
    if (phase==='done' || phase==='stopped') return 'closed'
    if (phase==='plan-review') return 'review'
    if (phase==='planning' || phase==='needs-plan') return 'planning'
    if (!current) return 'empty'
    if (current.status==='blocked') {
      if (current.blocked_on==='approval') return 'approval'
      if (current.blocked_on==='rejected') return 'rejected'
      if (current.blocked_on==='failure') return 'failure'
      return 'blocked'
    }
    if (goal.status==='blocked') return 'blocked'
    if (current.status==='running') return 'running'
    if (!goal.autorun) return 'manual'
    if (current.next_attempt_at) {
      if (!Number.isFinite(at)) return 'invalid'
      return at<=now ? 'due' : 'waiting'
    }
    return 'pending'
  }
  const queue = classify()
  return {
    goal,queue,index,current,
    retry:queue==='due' || queue==='waiting' ? at : null,
    attempts:goal.plan.reduce((sum,s) => sum+(s.attempts ?? 0),0),
    skipped:goal.plan.filter(s => s.status==='skipped').length,
    remaining:goal.plan.filter(s => !['done','completed','complete','skipped'].includes(s.status ?? '')).length,
  }
}

export type Position = ReturnType<typeof position>

export function queueRows(rows:Position[],mode:string,agent:string,order:string) {
  const selected = rows.filter(r => (!mode || r.queue===mode) && (!agent || r.goal.agent===agent))
  if (order==='retry') selected.sort((a,b) => (a.retry ?? Infinity)-(b.retry ?? Infinity))
  if (order==='attempts') selected.sort((a,b) => b.attempts-a.attempts)
  if (order==='remaining') selected.sort((a,b) => b.remaining-a.remaining)
  return selected
}

export function queueReport(rows:Position[]) {
  return {
    schema:'sentra.goal-queue.v1',
    goals:rows.map((r,i) => ({
      number:i+1,queue:r.queue,automatic:r.goal.autorun,steps:r.goal.plan.length,
      remaining:r.remaining,skipped:r.skipped,attempts:r.attempts,
      limit:r.goal.max_attempts ?? 3,
    })),
  }
}
