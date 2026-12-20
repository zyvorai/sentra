// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import type { Goal } from '../api/agentGateway'
import { businessDraft, playbooks } from '../lib/businessPlans'
import { inspect } from '../lib/goalBuilder'
import { goalLearning } from '../lib/goalLearning'
import GoalLearning from './GoalLearning'

const book = playbooks[0]
const lesson = 'private-lesson'
function goal(day: number, failed = 0, text = ''): Goal {
  const draft = businessDraft(book, 'agent', 'private-brief', text)!
  const request = inspect({ ...draft, attempts: '3' }).request!
  return {
    ...request, id: 'private-id-' + day, user_id: 'owner', created_at: new Date(2026, 0, day).toISOString(),
    status: failed ? 'blocked' : 'done',
    plan: request.plan.map((s, i) => ({
      ...s, last_error: 'private-error', detail: 'private-detail',
      status: i + 1 === failed ? 'blocked' : failed && i + 1 > failed ? 'pending' : 'done',
      attempts: i + 1 === failed ? 3 : failed && i + 1 > failed ? 0 : 1,
      blocked_on: i + 1 === failed ? 'failure' : null,
    })),
  }
}

it('counts distinct goals reaching each step, including recovered retries before a later failure', () => {
  const second = goal(2, 2)
  second.plan[0].attempts = 2
  const [group] = goalLearning([goal(1, 1), second, second, goal(3, 2), goal(4)], book, '')
  expect(group).toMatchObject({ total: 4, completed: 1, retried: 3 })
  expect(group.patterns).toMatchObject([
    { step: 1, reached: 4, failures: 1, recovered: 1 },
    { step: 2, reached: 3, failures: 2, recovered: 0 },
  ])
})

it('does not combine owners, agents, attempt limits or unrelated work', () => {
  const other = goal(5, 1)
  other.plan[0].input = { task: 'different' }
  const groups = goalLearning([goal(1, 1), { ...goal(2, 1), user_id: 'other' },
    { ...goal(3, 1), agent: 'other' }, { ...goal(4, 1), max_attempts: 4 }, other], book, '')
  expect(groups).toHaveLength(4)
  expect(groups.every(g => !g.patterns.length)).toBe(true)
})

it.each(['approval', 'rejected', 'unknown'])('excludes non-execution block %s', reason => {
  const row = goal(1, 3)
  row.plan[2].blocked_on = reason
  expect(goalLearning([row], book, '')).toEqual([])
})

it('excludes missing worker evidence, inconsistent lessons and incomplete records', () => {
  const rows = Array.from({ length: 7 }, (_, i) => goal(i + 1))
  rows[0].plan[0].attempts = 0
  rows[1].plan[2].status = 'skipped'
  rows[2].plan[2].requires_approval = false
  rows[3].plan[1].input = goal(1, 0, lesson).plan[1].input
  rows[4].created_at = 'invalid'
  rows[5].status = 'cancelled'
  rows[6].plan[0].attempts = 4
  expect(goalLearning(rows, book, lesson)).toEqual([])
})

it('uses only earlier no-lesson goals as baseline and exact lesson matches for comparison', () => {
  const rows = [goal(1, 1), goal(2), goal(3, 2), goal(4, 0, 'other'),
    goal(5, 0, lesson), goal(6, 0, lesson), goal(7, 2, lesson), goal(8)]
  const [group] = goalLearning(rows.reverse(), book, lesson)
  expect(group.comparison).toEqual({
    baseline: { total: 3, completed: 1, retried: 2 },
    observed: { total: 3, completed: 2, retried: 1 }, delta: 33,
  })
  expect(JSON.stringify(group)).not.toContain('private')
})

it('withholds differences for small samples and never renders the source inputs', () => {
  const rows = [goal(1, 2), goal(2, 2, lesson)]
  expect(goalLearning(rows, book, lesson)[0].comparison?.delta).toBeNull()
  expect(goalLearning(rows, book, '')[0].comparison).toBeUndefined()
  const html = renderToStaticMarkup(<GoalLearning goals={rows} book={book} lesson={lesson} propose={() => undefined}/>)
  expect(html).toContain('Review step 2 lesson')
  expect(html).toContain('Need at least three')
  expect(html).not.toContain('private')
})
