// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { describe, it, expect } from 'vitest'
import type { ShadowItem, ShadowRun, ShadowVerdict } from '../api/agentGateway'
import { headline } from './shadow'
import { snapshot, matchReplays, narrow, report } from './replayHistory'

function item(id: string, verdict: ShadowVerdict = 'same', cost = 2): ShadowItem {
  return {
    baseline_session: id,
    baseline_version: 'private-original',
    baseline_status: 'completed',
    baseline_cost: 1,
    candidate_session: 'private-copy',
    candidate_cost: cost,
    note: 'private note',
    verdict,
  }
}
function run(id: string, ...items: ShadowItem[]): ShadowRun {
  return {
    id,
    agent: 'private-agent',
    candidate_version: 'private-version',
    status: 'done',
    started_at: 'private-date',
    total: items.length,
    items,
  }
}
describe('replay summaries', () => {
  it('never reports noncompletion as an identical answer', () =>
    expect(headline(run('a', item('x', 'unchanged')))).toContain('did not finish'))
  it('reports improvements', () =>
    expect(headline(run('a', item('x', 'improved')))).toContain('now finish'))
  it('flags missing results', () => expect(headline({ ...run('a'), total: 1 })).toContain('Incomplete'))
  it('excludes incomplete outcomes and invalid costs', () => {
    const r = run(
      'a',
      item('a', 'improved'),
      item('b', 'regressed'),
      item('c', 'error'),
      item('d', 'same', NaN),
      item('e', 'changed', -1),
    )
    expect(snapshot(r).costs).toMatchObject({ pairs: 0, ratio: null })
  })
  it('computes portfolio ratios from totals', () => {
    const r = run('a', item('a'), { ...item('b', 'changed', 4), baseline_cost: 3 })
    expect(snapshot(r).costs).toMatchObject({ pairs: 2, before: 4, after: 6, ratio: 1.5 })
  })
  it('tracks new spend without dividing by zero', () => {
    expect(snapshot(run('a', { ...item('a'), baseline_cost: 0 })).costs).toMatchObject({
      newSpend: 1,
      ratio: null,
    })
  })
  it('combines note search with cost filter', () => {
    const rows = [item('a'), item('b', 'same', 0), item('c', 'error')]
    expect(narrow(rows, 'increase', ' NOTE ')).toEqual([rows[0]])
    expect(narrow(rows, 'unfinished', '')).toEqual([rows[2]])
    expect(narrow(rows, 'error', 'absent')).toEqual([])
  })
})
describe('matched replays', () => {
  const first = run('first', item('a'), item('b', 'regressed'), item('c', 'changed', 5))
  const second = run(
    'second',
    item('c', 'same', 3),
    item('b', 'improved'),
    item('a', 'regressed'),
    item('d'),
  )
  it('pairs by original id even when order and sample size differ', () => {
    const result = matchReplays(first, second)!
    expect(result.summary).toMatchObject({
      matched: 3,
      unmatchedAfter: 1,
      unmatchedBefore: 0,
      counts: { lost: 1, recovered: 1, bothFinished: 1 },
      costs: { pairs: 1, before: 5, after: 3, delta: -2 },
    })
  })
  it('rejects self and cross-agent pairs', () => {
    expect(matchReplays(first, first)).toBeNull()
    expect(matchReplays(first, { ...second, agent: 'other' })).toBeNull()
  })
  it('excludes ambiguous and inconsistent origins', () => {
    const next = run('next', item('a'), item('a'), { ...item('b'), baseline_version: 'other' })
    expect(matchReplays(first, next)?.summary.matched).toBe(0)
    expect(matchReplays(next, first)?.summary.matched).toBe(0)
  })
  it('separates errors and repeated failures', () => {
    const r = run('other', item('a', 'error'), item('b', 'unchanged'))
    expect(matchReplays(first, r)?.summary.counts).toMatchObject({ error: 1, bothFailed: 1, lost: 0 })
  })
  it('marks partial snapshots and omits private data', () => {
    const data = report({ ...second, status: 'running' }, first)
    expect(data.current.complete).toBe(false)
    expect(JSON.stringify(data)).not.toMatch(/private|first|second|baseline_session|candidate_session/)
  })
})
