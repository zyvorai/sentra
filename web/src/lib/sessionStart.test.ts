// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { describe, it, expect, vi } from 'vitest'
import type { AgentRecord, SessionView, createSession } from '../api/agents'
import {
  defaults,
  optionProblem,
  sessionBody,
  launcher,
  parseInput,
  occupancy,
  startFacts,
} from './sessionStart'
import { readiness } from './launch'

const agent: AgentRecord = {
  name: 'bot',
  version: 'v1',
  digest_sha256: 'd',
  created_at: '',
  manifest: { template: 'node', home_volume: { per_user: true }, max_concurrent_sessions: 2 },
}
const run: SessionView = {
  id: 'run',
  agent: 'bot',
  agent_version: 'v1',
  user_id: 'alice',
  status: 'hibernated',
  sandbox_id: 'box',
  created_at: '',
  updated_at: '',
  last_event_seq: 0,
}
const options = { ...defaults, user: 'alice' }
describe('session admission options', () => {
  it('requires explicit ownership for admin per-user starts', () => {
    expect(optionProblem(agent, defaults, true)).toContain('user ID')
    expect(() => sessionBody(agent, defaults, true)).toThrow()
  })
  it('sends rerun_of only when a run is being started again', () => {
    expect(sessionBody(agent, options, false, { a: 1 }, 'run-1')).toEqual({
      agent: 'bot',
      start_policy: 'prefer-warm',
      input: { a: 1 },
      rerun_of: 'run-1',
    })
    expect(sessionBody(agent, options, false, { a: 1 })).not.toHaveProperty('rerun_of')
  })
  it('never sends an operator override for a non-admin', () => {
    expect(sessionBody(agent, options, false)).toEqual({ agent: 'bot', start_policy: 'prefer-warm' })
  })
  it('leaves storage identity optional for ephemeral agents', () => {
    expect(sessionBody({ ...agent, manifest: { template: 'node' } }, defaults, true)).not.toHaveProperty(
      'user_id',
    )
  })
  it.each(['Alice', '_root', 'one..two', 'x'.repeat(33), 'a/b'])('rejects invalid owner %s', (user) =>
    expect(optionProblem(agent, { ...defaults, user }, true)).toBeTruthy(),
  )
  it('trims IDs, passes explicit lifetime and preserves null input', () => {
    expect(
      sessionBody(agent, { ...options, user: ' alice ', ttl: '30', policy: 'cold-only' }, true, null),
    ).toEqual({
      agent: 'bot',
      input: null,
      user_id: 'alice',
      ttl_seconds: 30,
      start_policy: 'cold-only',
    })
  })
  it.each(['0', '-1', '0.5', '1e9', '99999999999999999999'])('rejects invalid lifetime %s', (ttl) =>
    expect(optionProblem(agent, { ...options, ttl }, true)).toBeTruthy(),
  )
  it('requires configured warm capacity only in strict warm mode', () => {
    const strict = { ...options, policy: 'require-warm' as const }
    expect(optionProblem(agent, strict, true)).toContain('warm pool')
    expect(
      optionProblem({ ...agent, manifest: { template: 't', warm_pool_size: 1 } }, strict, true),
    ).toBeNull()
  })
  it('supports omitted input, text and structured JSON', () => {
    expect(parseInput('', 'json')).toEqual({ value: undefined })
    expect(parseInput(' word ', 'text')).toEqual({ value: ' word ' })
    expect(parseInput('[1,false]', 'json')).toEqual({ value: [1, false] })
    expect(parseInput('{', 'json')).toHaveProperty('error')
  })
  it('counts older and hibernated sessions but excludes other agents and terminal runs', () => {
    const rows = [
      run,
      { ...run, status: 'expired' },
      { ...run, agent: 'other' },
      { ...run, user_id: 'bob', agent_version: 'older' },
    ]
    expect(occupancy(agent, rows, 'alice')).toEqual({ active: 2, remaining: 0, existing: 'run' })
    expect(occupancy(agent, rows, '').existing).toBeUndefined()
  })
  it('displays actual cold fallback, zero latency and release status', () => {
    const facts = startFacts({
      ...run,
      start_policy: 'prefer-warm',
      start_mode: 'cold',
      startup_ms: 0,
      sandbox_released: true,
      expires_at: 'invalid',
    })
    expect(facts).toBe('Prefer warm · Cold start · 0 ms startup · Sandbox released')
    expect(startFacts(run)).toBe('')
  })
  it('recognizes a reviewed destination and literal parent domains', () => {
    const repo = { host: 'git.example.org', path: 'a/b' }
    const manifest = { template: 'node', egress_allow_hosts: ['.EXAMPLE.org.'] }
    expect(readiness({ ...agent, manifest }, repo, 'changeset').blockers).toEqual([])
    expect(
      readiness({ ...agent, manifest }, { ...repo, host: 'badexample.org' }, 'changeset').blockers,
    ).toHaveLength(1)
    const reviewed = readiness(
      { ...agent, manifest: { template: 'node', egress_mode: 'ask' } },
      repo,
      'changeset',
    )
    expect(reviewed.blockers).toEqual([])
    expect(reviewed.notes.join(' ')).toContain('review')
  })
})
describe('request identity', () => {
  const body = sessionBody(agent, options, true)
  it('coalesces simultaneous identical submissions and refuses concurrent edits', async () => {
    const send = vi.fn<typeof createSession>().mockResolvedValue(run)
    const start = launcher(send)
    const one = start(body, 'a'),
      two = start(body, 'a')
    expect(two).toBe(one)
    await expect(start({ ...body, input: 1 }, 'a')).rejects.toThrow(/already/)
    await one
    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0][0].request_id).toMatch(/^[a-f0-9]{32}$/)
  })
  it('reuses an uncertain request and rotates after success', async () => {
    const send = vi
      .fn<typeof createSession>()
      .mockRejectedValueOnce(Error('lost'))
      .mockResolvedValue(run)
    let count = 0
    const start = launcher(send, () => String(++count))
    await expect(start(body, 'a')).rejects.toThrow('lost')
    await start({ ...body }, 'a')
    await start({ ...body }, 'a')
    expect(send.mock.calls.map(([v]) => v.request_id)).toEqual(['1', '1', '2'])
  })
  it('separates actors, owners, inputs, policies and lifetimes', async () => {
    const send = vi.fn<typeof createSession>().mockRejectedValue(Error('lost'))
    let count = 0
    const start = launcher(send, () => String(++count))
    for (const patch of [
      {},
      { input: 'new' },
      { user_id: 'b' },
      { ttl_seconds: 3 },
      { start_policy: 'cold-only' as const },
    ]) {
      await expect(start({ ...body, ...patch }, 'a')).rejects.toThrow()
    }
    await expect(start({ ...body, start_policy: 'cold-only' }, 'b')).rejects.toThrow()
    expect(count).toBe(6)
  })
})
