// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { expect, it } from 'vitest'
import type { Goal } from '../api/agentGateway'
import { assertCurrentReview, attemptLimit, goalMatches, goalPhase } from './goals'

const empty: Goal = { id: 'one', title: 'Billing', agent: 'accounts', description: 'March', status: 'open', autorun: false, plan: [] }
const proposal = {
  steps: [{ title: 'Check invoices', input: { period: 3 }, requires_approval: true }],
  session_id: 'review', proposed_at: '2026-01-01', tainted: true,
}
const review = { ...empty, proposed_plan: proposal }

it('recognizes runtime proposals with an empty accepted plan', () => {
  expect(goalPhase(review)).toBe('plan-review')
  expect(goalPhase({ ...review, planning_session_id: 'next' })).toBe('plan-review')
  expect(goalPhase({ ...empty, planning_session_id: 'next' })).toBe('planning')
})

it('prioritizes terminal status over old proposal data', () => {
  expect(goalPhase({ ...review, status: 'cancelled' })).toBe('stopped')
  expect(goalPhase({ ...review, status: 'done' })).toBe('done')
})

it('identifies blocked goals and individual blocked steps', () => {
  expect(goalPhase({ ...empty, status: 'blocked' })).toBe('blocked')
  expect(goalPhase({ ...empty, plan: [{ title: 'Wait', status: 'blocked' }] })).toBe('blocked')
})

it('filters agent, description and proposed steps while excluding payload data', () => {
  for (const text of ['ACCOUNT', 'march', 'invoice']) expect(goalMatches(review, text, 'plan-review')).toBe(true)
  expect(goalMatches(review, 'period', '')).toBe(false)
  expect(goalMatches(review, '', 'running')).toBe(false)
})

it('invalidates a decision when the reviewed goal changes', () => {
  expect(() => assertCurrentReview(review, structuredClone(review))).not.toThrow()
  for (const change of [
    { id: 'another' }, { autorun: true }, { status: 'done' }, { proposed_plan: null },
    { proposed_plan: { ...proposal, tainted: false } },
    { proposed_plan: { ...proposal, session_id: 'replacement' } },
    { proposed_plan: { ...proposal, steps: [{ ...proposal.steps[0], input: { period: 4 } }] } },
  ]) expect(() => assertCurrentReview(review, { ...review, ...change })).toThrow(/changed/)
})

it('accepts only worker retry limits from one through ten', () => {
  for (const value of ['', '0', '11', '-1', '1.5', '1e0']) expect(attemptLimit(value)).toBeNull()
  expect(attemptLimit('1')).toBe(1)
  expect(attemptLimit('10')).toBe(10)
})
