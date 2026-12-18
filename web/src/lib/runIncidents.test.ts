// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { describe, expect, it } from 'vitest'
import type { RunReport, SessionView } from '../api/agents'
import { failureRate, handoff, incidents, inspectFailures, signal } from './runIncidents'

const end = Date.parse('2026-12-01T12:01:00Z')
const minute = 60_000
function run(id: string, age: number, overrides: Partial<SessionView> = {}): SessionView {
  return { id, agent: 'private-agent', agent_version: 'private-version', status: 'failed',
    created_at: new Date(end - 2 * minute).toISOString(), updated_at: new Date(end - age).toISOString(),
    sandbox_id: 'private-sandbox', error: 'private-error', input: { key: 'private-input' }, last_event_seq: 2,
    ...overrides }
}
function report(id: string): RunReport {
  return { agent: 'private-agent', session_id: id, status: 'failed', generated_at: '', did: [],
    checked: [{ check: 'private-check', result: 'failed', source: 'host' }],
    remaining: [{ what: 'private-task' }], rollback: [], not_checked: [] }
}

describe('run incident review', () => {
  it('classifies broad signals without echoing arbitrary text', () => {
    for (const [error, category] of [['HTTP 403', 'Authorization'], ['OOMKilled', 'Memory'],
      ['read-only file system', 'Storage'], ['http 429', 'Throttling'], ['ECONNREFUSED', 'Network'],
      ['deadline exceeded', 'Timeout'], ['private-error', 'Other']]) {
      expect(signal({ error, status: 'failed' })).toBe(category)
    }
    expect(signal({ status: 'expired', error: 'out of memory' })).toBe('Expired')
  })
  it('uses distinct adjacent windows with explicit denominators and no cancelled runs', () => {
    const data = incidents([run('a', 0), run('b', minute - 1, { status: 'completed' }),
      run('c', minute), run('d', minute + 1, { status: 'expired' }), run('e', 2 * minute),
      run('f', 0, { status: 'cancelled' }), run('g', 0, { status: 'running' })], end, 1)
    expect(data.current).toEqual({ completed: 1, failed: 1, expired: 0 })
    expect(data.previous).toEqual({ completed: 0, failed: 1, expired: 1 })
    expect(data.groups[0].prior).toBe(1)
    expect(failureRate(data.current)).toBe(0.5)
    expect(failureRate(incidents([], end, 1).current)).toBeNull()
  })
  it('ignores duplicate IDs, malformed timestamps and clock skew', () => {
    const data = incidents([run('a', 0), run('a', 5), run('b', -1000),
      run('c', 1, { updated_at: 'unknown' })], end, 15)
    expect(data.invalid).toBe(3)
    expect(data.current.failed).toBe(1)
    expect(() => incidents([], end, 0)).toThrow()
  })
  it('selects a sliding burst across clock boundaries by distinct agent count', () => {
    const runs = [run('a', 0), run('b', minute, { agent: 'two' }),
      run('c', 5 * minute, { agent: 'three' }), run('d', 5 * minute + 1, { agent: 'four' })]
    const data = incidents(runs, end, 60)
    expect(data.burst).toEqual({ first: end - 5 * minute, last: end, agents: 3, runs: 3 })
    expect(incidents(runs, end, 60, 'two').burst).toBeNull()
    expect(incidents([...runs].reverse(), end, 60)).toEqual(data)
  })
  it('retains repeated agents in a sliding window until their last observation leaves', () => {
    const data = incidents([run('1', 0), run('2', 2000), run('3', 301000, { agent: 'two' }),
      run('4', 302000, { agent: 'three' })], end, 15)
    expect(data.burst).toMatchObject({ agents: 3, runs: 3 })
  })
  it('distinguishes deployment versions and removes identifiers from aggregate exports', () => {
    const data = incidents([run('private-id', 0), run('second-id', 10, { agent_version: 'other-version' })], end, 60)
    expect(data.groups[0].versions).toHaveLength(2)
    const summary = handoff(data, false)
    expect(summary.signals[0]).toMatchObject({ agents: 1, deployments: 2, runs: 2 })
    expect(JSON.stringify(summary)).not.toMatch(/private|second-id|other-version/)
    expect(JSON.stringify(data)).not.toMatch(/private-error|private-input|private-sandbox/)
  })
  it('bounds sample size and concurrency and ignores unavailable or mismatched host evidence', async () => {
    const group = incidents(Array.from({ length: 30 }, (_, i) => run(String(i), i)), end, 60).groups[0]
    const ids: string[] = []
    let active = 0
    let high = 0
    const result = await inspectFailures(group, async id => {
      ids.push(id)
      high = Math.max(high, ++active)
      await Promise.resolve()
      active--
      if (id === '0') throw new Error('unavailable')
      if (id === '1') return report('wrong')
      if (id === '2') return { ...report(id), agent: 'other' }
      if (id === '3') return { ...report(id), status: 'completed' }
      if (id === '4') return { ...report(id), checked: [] }
      return report(id)
    }, new AbortController().signal)
    expect(high).toBe(3)
    expect(ids).toEqual(Array.from({ length: 12 }, (_, i) => String(i)))
    expect(result).toEqual({ sampled: 12, unavailable: 4, failedChecks: 7, noChecks: 1, openItems: 8, rollbackEntries: 0 })
  })
  it('stops dispatching and discards stale evidence on a selection change', async () => {
    const controller = new AbortController()
    const group = incidents(Array.from({ length: 8 }, (_, i) => run(String(i), i)), end, 60).groups[0]
    let called = 0
    const result = await inspectFailures(group, async id => {
      called++
      controller.abort()
      return report(id)
    }, controller.signal)
    expect(result).toBeNull()
    expect(called).toBe(1)
  })
})
