// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { describe, it, expect } from 'vitest'
import {
  assess,
  initialPolicy,
  cohort,
  interval,
  reviewQueue,
  samples,
  type Sample,
} from './rolloutReview'
import type { SessionView } from '../api/agents'
import type { FeedbackVote } from '../api/agentGateway'
const session: SessionView = {
  agent: 'a',
  agent_version: 'v1',
  id: '1',
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '',
  status: 'completed',
  last_event_seq: 1,
  sandbox_id: '',
}
const vote: FeedbackVote = {
  id: 'v',
  session_id: '1',
  agent: 'a',
  agent_version: 'v1',
  at: '',
  rating: 'down',
}
const now = Date.parse('2026-01-02T00:00:00Z')
const run = (sessions: SessionView[], votes: FeedbackVote[] = [], roots = true) =>
  samples(sessions, votes, 'a', 1, now, roots)
function stats(...values: Sample['outcome'][]) {
  return cohort(
    values.map((outcome) => ({ id: '1', version: 'v1', at: 0, outcome, corrected: false })),
    'v1',
  )
}
describe('rollout cohorts', () => {
  it('counts multiple reviewers once and retains disagreements', () => {
    const { rows } = run([session], [vote, { ...vote, id: '2', rating: 'up', correction: 'answer' }])
    expect(cohort(rows, 'v1')).toMatchObject({ rated: 1, mixed: 1, issues: 1 })
    expect(reviewQueue(rows, 'v1', 'corrected')).toHaveLength(1)
    expect(reviewQueue(rows, 'v2', 'issues')).toEqual([])
  })
  it('ignores feedback for another identity', () => {
    const { rows } = run(
      [session],
      [
        { ...vote, agent: 'b' },
        { ...vote, agent_version: 'other' },
        { ...vote, session_id: 'other' },
      ],
    )
    expect(rows[0].outcome).toBe('unrated')
  })
  it('filters children before counting eligible runs', () => {
    const child = { ...session, parent_session_id: 'parent' }
    expect(run([child]).rows).toEqual([])
    expect(run([child], [], false).rows).toHaveLength(1)
  })
  it('reports exclusions independently of the window', () => {
    expect(
      run([
        session,
        { ...session, created_at: 'bad' },
        { ...session, created_at: '2026-01-03' },
        { ...session, created_at: '2025-12-31' },
        { ...session, status: 'cancelled' },
        { ...session, agent_version: '' },
      ]),
    ).toMatchObject({ invalid: 2, excluded: 2, rows: [{ id: '1' }] })
  })
  it('separates execution failures from rated completions', () => {
    const { rows } = run([{ ...session, status: 'failed' }], [vote])
    expect(cohort(rows, 'v1')).toMatchObject({
      failed: 1,
      rated: 0,
      completion: 0,
      issueRate: null,
      coverage: null,
    })
    expect(reviewQueue(rows, 'v1', 'failures')).toHaveLength(1)
  })
  it('bounds response bias', () =>
    expect(stats('negative', 'positive', 'unrated', 'unrated')).toMatchObject({
      best: 0.25,
      worst: 0.75,
      coverage: 0.5,
      issueRate: 0.5,
    }))
  it('handles empty and extreme intervals', () => {
    expect(interval(0, 0)).toBeNull()
    expect(interval(0, 10)?.low).toBe(0)
    expect(interval(10, 10)?.high).toBe(1)
    expect(interval(5, 10)?.low).toBeCloseTo(0.2366, 4)
  })
})
describe('review policy', () => {
  const policy = { ...initialPolicy, minimum: '1' }
  const base = stats('positive')
  it('keeps warnings when evidence is limited', () => {
    const result = assess(base, stats('failed'), initialPolicy)
    expect(result?.state).toBe('Insufficient evidence')
    expect(result?.warnings).toHaveLength(1)
    expect(result?.issueChange).toBeNull()
  })
  it('allows equality at every threshold', () => {
    expect(
      assess(base, stats('negative', 'positive', 'unrated', 'unrated'), {
        ...policy,
        increase: '50',
        coverage: '50',
      })?.state,
    ).toBe('Within tolerances')
  })
  it('flags both changes', () =>
    expect(assess(base, stats('failed', 'negative'), policy)?.warnings).toHaveLength(2))
  it('requires coverage even when rated sample is large enough', () =>
    expect(assess(base, stats('positive', 'unrated'), { ...policy, coverage: '51' })?.gaps).toHaveLength(
      1,
    ))
  it.each([{ minimum: '0' }, { coverage: '101' }, { drop: '-1' }, { increase: '' }])(
    'rejects invalid controls %j',
    (change) => expect(assess(base, base, { ...policy, ...change })).toBeNull(),
  )
})
