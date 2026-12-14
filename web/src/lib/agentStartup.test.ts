// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { it, expect } from 'vitest'
import type { SessionView } from '../api/agents'
import { DAY } from './agentInsights'
import { startupReport, startupSummary, parseTarget, type Scope } from './agentStartup'

const now = Date.UTC(2026, 1, 1)
function row(fields: Partial<SessionView> = {}, age = 0): SessionView {
  return {
    id: 'private-run',
    agent: 'private-agent',
    agent_version: 'private-v',
    input: 'private-input',
    sandbox_id: 'private-sandbox',
    last_event_seq: 1,
    created_at: new Date(now - age).toISOString(),
    updated_at: new Date(now).toISOString(),
    status: 'completed',
    start_policy: 'prefer-warm',
    start_mode: 'warm',
    startup_ms: 100,
    ...fields,
  }
}
function report(rows: SessionView[], scope: Partial<Scope> = {}) {
  return startupReport(rows, { agent: '', version: '', policy: '', days: 1, target: 100, ...scope }, now)
}

it('assigns every boundary once, even at the snapshot instant', () => {
  const r = report(
    [0, DAY / 24, DAY, DAY + 1, 2 * DAY, 2 * DAY + 1, -1]
      .map((age) => row({}, age))
      .concat(row({ created_at: 'invalid' })),
  )
  expect(r.current.all.sessions).toBe(3)
  expect(r.previous.all.sessions).toBe(2)
  expect(r.invalidDates).toBe(2)
  expect(r.trend).toHaveLength(24)
  expect(r.trend[0].sessions).toBe(1)
  expect(r.trend[23].sessions).toBe(2)
  expect(report([], { days: 30 }).trend).toHaveLength(30)
})
it('retains zero and ignores malformed or unavailable measurements', () => {
  const r = report(
    [0, 100, 101, undefined, null, Infinity, NaN, -1, 1.5].map((startup_ms) => row({ startup_ms })),
  )
  expect(r.current.all).toEqual({ samples: 3, sessions: 9, p50: 100, p95: 101, over: 1 })
  expect(r.slow.map((r) => r.startup_ms)).toEqual([101])
  expect(r.previous.all.p95).toBeNull()
})
it('uses nearest rank and descending slowest first', () => {
  const r = report(
    Array.from({ length: 20 }, (_, i) => row({ startup_ms: i + 1 })),
    { target: 18 },
  )
  expect(r.current.all).toMatchObject({ p50: 10, p95: 19 })
  expect(r.slow.map((s) => s.startup_ms)).toEqual([20, 19])
})
it('separates policy from outcome and keeps untimed starts in utilization', () => {
  const r = report([
    row(),
    row({ start_mode: 'cold', startup_ms: null }),
    row({ start_mode: 'cold', start_policy: 'cold-only' }),
    row({ start_policy: 'require-warm' }),
    row({ start_mode: undefined }),
    row({ start_policy: undefined }),
  ])
  expect(r.current).toMatchObject({ hits: 1, fallback: 1, forced: 1, unknownMode: 1, hitRate: 0.5 })
  expect(r.releases[0].pair).toBeNull()
  expect(report([row({ start_policy: 'require-warm' })]).current.hitRate).toBeNull()
})
it('pairs only timed prefer-warm extremes within one release and escapes IDs', () => {
  const r = report([
    row(),
    row({ id: 'a/b', startup_ms: 0 }),
    row({ start_mode: 'cold', id: 'b&c', startup_ms: 800 }),
    row({ start_mode: 'cold', startup_ms: 500 }),
    row({ start_mode: 'cold', startup_ms: 900, start_policy: 'cold-only' }),
    row({ agent_version: 'v2', startup_ms: 2000 }),
  ])
  expect(r.releases.map((g) => g.pair)).toEqual(['a=a%2Fb&b=b%26c', null])
  expect(JSON.stringify(startupSummary(r))).not.toMatch(/private|a%2F|b%26/)
})
it('filters both windows and preserves separate group keys', () => {
  const rows = [
    row({ agent: 'a:b', agent_version: 'c' }),
    row({ agent: 'a', agent_version: 'b:c' }),
    row({ agent: 'a', agent_version: 'v2' }),
    row({ agent: 'a', agent_version: 'b:c', start_policy: 'require-warm' }, DAY + 1),
  ]
  expect(report(rows).releases).toHaveLength(3)
  const r = report(rows, { agent: 'a', version: 'b:c', policy: 'prefer-warm' })
  expect(r.current.all.samples).toBe(1)
  expect(r.previous.all.samples).toBe(0)
})
it('rejects invalid and unsafe targets', () => {
  expect(parseTarget('100')).toBe(100)
  for (const raw of ['', '0', '-1', '2.5', '1e3', '9007199254740992'])
    expect(parseTarget(raw)).toBeNull()
})
