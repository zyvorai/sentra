// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { describe, expect, it } from 'vitest'
import type { AgentRecord, SessionView, RunReport } from '../api/agents'
import { agentShape, compareEvidence, proposal, rehearse, shortlist, signals, waves } from './operationsLab'

const agent = (name: string): AgentRecord => ({
  name, digest_sha256: 'a'.repeat(64), version: 'a'.repeat(12), created_at: '',
  manifest: { template: 'base', egress_mode: 'deny' },
})
const run = { id: 'one', agent: 'sre', status: 'completed' } as SessionView

describe('Operations Lab', () => {
  it('extracts bounded categories without including log contents or machine identity', () => {
    const result = signals(['Out of memory: secret', 'No space left', 'connection refused', 'kernel panic'])
    expect(result).toEqual({ sampled: 4, memory: 1, storage: 1, network: 1, panic: 1 })
    const vm = { name: 'private', image: 'secret', state: 'failed' as const, cpus: 2, memory: 1024 }
    const changes = rehearse(vm, result, { state: 'running', cpus: 1, memory: 2048 })
    expect(changes.checks.map(c => c.pass)).toEqual([true, false, true, true])
    expect(changes.review).toHaveLength(3)
    expect(JSON.stringify(changes)).not.toMatch(/secret|private/)
    expect(vm.state).toBe('failed')
  })
  it('schedules within all resource limits and surfaces missing and oversized requests', () => {
    const limit = { cpus: 4, memory: 4096, gpus: 1 }
    const items = ['a', 'b', 'c'].map(name => ({ name, cpus: 2, memory: 2048, gpus: 1 }))
    const result = waves([...items, agentShape(agent('unset')), { ...limit, name: 'large', cpus: 8 }], limit)
    expect(result.batches).toHaveLength(3)
    expect(result.blocked).toEqual(['large', 'unset'])
    expect(waves(items.map(item => ({ ...item, gpus: 0 })), limit).batches).toHaveLength(2)
    expect(() => waves(items, { ...limit, memory: -1 })).toThrow()
  })
  it('selects mission matches before other deployments and bounds parallel starts', () => {
    const all = ['a', 'b', 'c', 'vmware', 'sre', 'gryvia'].map(agent)
    const team = shortlist(all, 'migration')
    expect(team).toHaveLength(3)
    expect(team[0].name).toBe('vmware')
    expect(shortlist(all, 'capacity')[0].name).toBe('gryvia')
    expect(shortlist(all, 'incident')[0].name).toBe('sre')
    expect(all[0].name).toBe('a')
  })
  it('uses pinned cold starts and keeps branch provenance without inheriting inputs', () => {
    const a = agent('sre')
    const first = proposal(a, 'group', 0, {}, run)
    expect(first.request).toEqual({ request_id: 'lab:group:0', agent: 'sre', start_policy: 'cold-only',
      rerun_of: 'one', input: {} })
    expect(proposal(a, 'group', 1, {}).request.request_id).not.toBe(first.request.request_id)
    expect(() => proposal({ ...a, version: 'stale' }, 'group', 0, {})).toThrow()
    expect(() => proposal(a, 'group', 0, {}, { ...run, status: 'running' })).toThrow()
    expect(() => proposal(agent('other'), 'group', 0, {}, run)).toThrow()
  })
  it('requires positive matching host evidence before suggesting human review', () => {
    const report: RunReport = { session_id: 'one', agent: 'sre', status: 'completed', generated_at: '',
      did: [], checked: [], not_checked: [], remaining: [], rollback: [] }
    expect(compareEvidence(run, report).reviewable).toBe(false)
    report.checked.push({ check: 'build', result: 'passed', source: 'host' })
    expect(compareEvidence(run, report).reviewable).toBe(true)
    expect(compareEvidence(run, { ...report, not_checked: ['deploy'] }).reviewable).toBe(false)
    expect(() => compareEvidence(run, { ...report, session_id: 'other' })).toThrow()
  })
})
