// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { describe, it, expect } from 'vitest'
import { breakdown, defaults, report, reviews, totals, type Filters } from './feedbackReview'
import type { FeedbackVote } from '../api/agentGateway'
const first: FeedbackVote = {
  id: 'private-id',
  session_id: 'private-run',
  agent: 'private-agent',
  agent_version: 'private-version',
  rating: 'down',
  note: 'Private issue',
  correction: 'private answer',
  at: '2026-01-02T00:00:00Z',
  user_id: 'private-user',
}
const items: FeedbackVote[] = [
  first,
  {
    ...first,
    id: 'second',
    user_id: 'second',
    rating: 'up',
    note: '',
    correction: '',
    at: '2026-01-01T00:00:00Z',
  },
  { ...first, id: 'third', session_id: 'other', agent_version: '2', correction: '  ', at: 'invalid' },
]
const now = Date.parse('2026-01-03T00:00:00Z')
const select = (f: Partial<Filters> = {}) => reviews(items, { ...defaults, ...f }, now)
describe('feedback review', () => {
  it('counts votes separately from runs', () =>
    expect(totals(select())).toEqual({
      runs: 2,
      up: 1,
      down: 2,
      disputed: 1,
      corrected: 1,
      positivePercent: 33,
    }))
  it('does not infer a positive share from an empty set', () =>
    expect(totals([]).positivePercent).toBeNull())
  it('retains disagreement when searching corrections', () =>
    expect(select({ query: ' ANSWER ' })[0].votes).toHaveLength(2))
  it('includes exact window boundary and excludes invalid dates before grouping', () =>
    expect(totals(select({ days: '1' }))).toMatchObject({ runs: 1, up: 0, disputed: 0 }))
  it('excludes future votes from bounded windows', () =>
    expect(reviews([first], { ...defaults, days: '7' }, now - 90000000)).toEqual([]))
  it.each([
    ['mixed', 1],
    ['negative', 2],
    ['corrected', 1],
    ['missing', 1],
  ] as const)('filters %s', (queue, n) => expect(select({ queue })).toHaveLength(n))
  it('matches agent and version exactly', () => {
    expect(select({ agent: 'private' })).toHaveLength(0)
    expect(select({ version: '2' })[0].id).toBe('other')
  })
  it('separates identical versions across agents', () =>
    expect(
      breakdown(reviews([...items, { ...first, agent: 'other', session_id: 'new' }], defaults, now)),
    ).toHaveLength(3))
  it('excludes free text and identifiers from exports', () => {
    const result = report(select(), now)
    expect(JSON.stringify(result)).not.toMatch(/private|second|other|third/i)
    expect(result.groups.map((g) => g.group)).toEqual([1, 2])
  })
})
