// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import type { SessionView } from '../api/agents'
import { DAY } from './agentInsights'

export function objective(target: string, seconds: string) {
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(target) || !/^\d{1,7}$/.test(seconds)) return null
  const bp = Math.round(Number(target)*100)
  const deadline = Number(seconds)*1000
  return bp > 0 && bp <= 10000 && deadline > 0 ? {bp, deadline} : null
}

type Goal = NonNullable<ReturnType<typeof objective>>
type Reason = 'failed' | 'expired' | 'late'
interface Miss {
  session: SessionView
  reason: Reason
  elapsed: number | null
}

// Count whole missed runs using integer basis points. A fractional allowance
// cannot be spent on a whole failure without dropping below the target.
export function budget(good: number, missed: number, bp: number) {
  const total = good + missed
  const allowance = Math.floor(total*(10000-bp)/10000)
  const deficit = total*bp - good*10000
  const recovery = deficit <= 0 ? 0 : bp === 10000 ? null : Math.ceil(deficit/(10000-bp))
  return {
    total, good, missed, allowance, remaining: allowance-missed,
    rate: total ? good/total : null,
    state: !total ? 'No sample' : deficit > 0 ? 'Below target' : 'On target',
    recovery: total ? recovery : null,
  }
}

function evaluate(rows: SessionView[], goal: Goal, now: number) {
  const misses: Miss[] = []
  let invalid = 0, excluded = 0, good = 0
  const reasons = { failed: 0, expired: 0, late: 0 }
  for (const session of rows) {
    const { status } = session
    if (status === 'failed' || status === 'expired') {
      reasons[status]++
      misses.push({session, reason: status, elapsed: null})
    } else if (status === 'completed') {
      const end = Date.parse(session.updated_at)
      const elapsed = end - Date.parse(session.created_at)
      if (!Number.isFinite(end) || end > now || elapsed < 0) invalid++
      else if (elapsed <= goal.deadline) good++
      else {
        reasons.late++
        misses.push({session, reason:'late', elapsed})
      }
    } else excluded++
  }
  misses.sort((a,b) => Date.parse(b.session.created_at)-Date.parse(a.session.created_at))
  return { misses, summary: { ...budget(good,misses.length,goal.bp), reasons, excluded, invalid } }
}

export function review(rows: SessionView[], agent: string, days: number, now: number, goal: Goal) {
  const start = now - days*DAY
  const current: SessionView[] = [], previous: SessionView[] = []
  for (const row of rows) {
    if (agent && row.agent !== agent) continue
    const time = Date.parse(row.created_at)
    if (!(time >= start-days*DAY && time <= now)) continue
    if (time >= start) current.push(row)
    else previous.push(row)
  }
  const {misses,summary} = evaluate(current,goal,now)
  return {
    misses,
    report: {
      schema:'sentra.run-objective.v1', days, scope:agent ? 'single agent' : 'all visible agents',
      targetBasisPoints:goal.bp, deadlineMs:goal.deadline,
      current:summary, previous:evaluate(previous,goal,now).summary,
    },
  }
}
