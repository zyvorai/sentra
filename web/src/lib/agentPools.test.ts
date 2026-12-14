// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { describe, it, expect } from 'vitest'
import type { AgentRecord } from '../api/agents'
import { consistent, measure, scan, scenario, selectAgents, summary, type Pool } from './agentPools'
const agent: AgentRecord = {
  name: 'alpha',
  version: 'v1',
  manifest: { template: 'node', warm_pool_size: 2, max_concurrent_sessions: 3, owner: 'DevOps' },
  created_at: '',
  digest_sha256: '',
}
const member = {
  agent: 'alpha',
  agent_version: 'v1',
  sandbox_id: 'private',
  updated_at: '2026-01-01T00:00:00Z',
  state: 'ready' as const,
}
const pool: Pool = {
  agent: 'alpha',
  agent_version: 'v1',
  desired: 2,
  ready: 1,
  claiming: 1,
  reconciling: 0,
  sandboxes: [member, { ...member, state: 'claiming', sandbox_id: 'other' }],
}
const at = Date.parse('2026-01-01T00:05:00Z')
const result = { name: 'alpha', pool, at }
describe('agent pools', () => {
  it('checks identity, unique membership and state counts', () => {
    expect(consistent(pool, 'alpha')).toBe(true)
    expect(consistent(pool, 'other')).toBe(false)
    expect(consistent({ ...pool, ready: 2 }, 'alpha')).toBe(false)
    expect(consistent({ ...pool, desired: -1 }, 'alpha')).toBe(false)
    expect(consistent({ ...pool, sandboxes: [member, { ...member, state: 'claiming' }] }, 'alpha')).toBe(
      false,
    )
    expect(consistent({ ...pool, agent_version: 'old' }, 'alpha')).toBe(false)
  })
  it('does not count claiming sandboxes as ready', () => {
    expect(measure(result, agent, 5, 5)).toMatchObject({
      shortage: 1,
      slow: 1,
      warm: 1,
      cold: 2,
      excess: 2,
    })
  })
  it('only flags transitions at or beyond the selected age', () => {
    expect(measure(result, agent, 6, 5)?.slow).toBe(0)
    expect(measure({ ...result, at: 0 }, agent, 5, 5)).toMatchObject({ unknown: 2, slow: 0 })
  })
  it('drops drifted versions from the scenario but keeps observed inventory', () => {
    const row = measure(result, { ...agent, version: 'next' }, 5, 3)!
    expect(row).toMatchObject({ drift: true, warm: null, cold: null, excess: null })
    expect(summary([row])).toMatchObject({ ready: 1, drift: 1, cold: 0, warm: 0 })
  })
  it('supports an uncapped agent', () => {
    expect(
      measure(result, { ...agent, manifest: { template: 'node', warm_pool_size: 2 } }, 5, 100),
    ).toMatchObject({ cold: 99, excess: 0 })
  })
  it('does not offset a shortage with another pool surplus or leak names', () => {
    const a = measure(result, agent, 5, 5)!
    const b = measure({ ...result, pool: { ...pool, desired: 0 } }, agent, 5, 5)!
    const report = summary([a, b])
    expect(report).toMatchObject({ shortage: 1, surplus: 1 })
    expect(JSON.stringify(report)).not.toMatch(/private|alpha|v1|DevOps/)
  })
  it('scopes by owner, name and configuration', () => {
    const disabled = { ...agent, name: 'beta', manifest: { template: 'node' } }
    expect(selectAgents([agent, disabled], 'dev', true)).toEqual([agent])
    expect(selectAgents([agent, disabled], '', true)).toEqual([agent])
    expect(selectAgents([agent, disabled], 'BETA', false)).toEqual([disabled])
  })
  it.each(['0', '-1', '1.5', '100000', 'NaN'])('rejects invalid inputs %s', (v) => {
    expect(scenario(v, '1')).toBeNull()
    expect(scenario('1', v)).toBeNull()
  })
  it('caps concurrency, deduplicates and isolates failures', async () => {
    let active = 0,
      peak = 0
    const received: string[] = []
    await scan(
      ['a', 'a', 'b', 'c', 'd', 'e', 'f'],
      new AbortController().signal,
      async (name) => {
        peak = Math.max(peak, ++active)
        await Promise.resolve()
        active--
        if (name === 'a') throw new Error('offline')
        if (name === 'b') return pool
        return { ...pool, agent: name, sandboxes: pool.sandboxes.map((m) => ({ ...m, agent: name })) }
      },
      (r) => received.push(r.name + (r.pool ? ' ok' : ' failed')),
    )
    expect(peak).toBe(4)
    expect(received.sort()).toEqual(['a failed', 'b failed', 'c ok', 'd ok', 'e ok', 'f ok'])
  })
  it('suppresses late completions and stops scheduling on abort', async () => {
    const c = new AbortController()
    let calls = 0
    await scan(
      ['a', 'b', 'c', 'd', 'e'],
      c.signal,
      async () => {
        calls++
        c.abort()
        return pool
      },
      () => {
        throw Error('late result')
      },
    )
    expect(calls).toBe(1)
  })
})
