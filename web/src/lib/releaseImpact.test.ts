// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { expect, it, describe } from 'vitest'
import type { AgentRecord, AgentManifest, SessionView, SkillRecord } from '../api/agents'
import {
  activeInventory,
  capacity,
  demand,
  hiddenChanges,
  ruleDelta,
  skillDelta,
  waves,
} from './releaseImpact'
import { verifyPins } from './releaseSkills'
import { manifestChanges } from './releaseReview'

const base: AgentManifest = { template: 'node' }
const agent: AgentRecord = {
  name: 'bot',
  version: 'active',
  created_at: '',
  digest_sha256: 'a',
  manifest: base,
}
const session: SessionView = {
  agent: 'bot',
  id: 'run',
  agent_version: 'active',
  status: 'running',
  created_at: '2026-01-01',
  updated_at: '',
  last_event_seq: 0,
  sandbox_id: '',
}
describe('release configuration', () => {
  it('covers compute, data and broker settings', () => {
    const manifest: AgentManifest = {
      ...base,
      gpus: 1,
      resources: { memory_mib: 512, vcpus: 1 },
      cell_backend: 'qemu',
      dlp: true,
      egress_mode: 'ask',
      home_volume: { guest_path: '/home' },
    }
    const fields = manifestChanges(agent, { ...agent, manifest }).map((c) => c.field)
    expect(fields).toEqual(
      expect.arrayContaining([
        'GPUs',
        'Memory (MiB)',
        'Cell backend',
        'vCPUs',
        'Unlisted hosts',
        'Guest mount path',
        'Sensitive data review',
      ]),
    )
  })
  it('merges skill changes by name and ignores order', () => {
    expect(skillDelta({ ...base, skills: ['b@1', 'a@1'] }, { ...base, skills: ['a@2', 'b@1'] })).toEqual(
      [{ kind: 'Skill version', before: 'a@1', after: 'a@2' }],
    )
  })
  it('normalizes rule method, host and path order', () => {
    const a = { host: 'EXAMPLE.org', methods: ['get', 'head'], path_prefixes: ['/a', '/b'] }
    const b = { host: 'example.org', methods: ['HEAD', 'GET'], path_prefixes: ['/b', '/a'] }
    expect(ruleDelta({ ...base, egress_rules: [a, a] }, { ...base, egress_rules: [b] })).toEqual({
      removed: [],
      added: [],
    })
  })
  it('keeps alternatives separate and hides opaque fields', () => {
    const rule = { host: 'example.org', rpc_methods: ['private-method'] }
    const result = ruleDelta(
      { ...base, egress_rules: [rule] },
      { ...base, egress_rules: [{ host: rule.host }] },
    )
    expect(result.added).toHaveLength(1)
    expect(result.removed).toHaveLength(1)
    expect(JSON.stringify(result)).not.toContain('private-method')
  })
  it('flags unknown top-level changes without disclosing values or keys', () => {
    const m = { ...base, custom: { b: 1, a: 'private-value' } }
    const other = { ...base, custom: { a: 'private-value', b: 1 } }
    expect(hiddenChanges(m, other)).toBe(0)
    expect(manifestChanges(agent, { ...agent, manifest: m })).toEqual([
      {
        area: 'Additional',
        field: 'Other runtime settings',
        before: 'Values hidden',
        after: '1 field changed',
      },
    ])
  })
})
describe('session pressure', () => {
  it('counts nonterminal sessions across versions and excludes unrelated agents', () => {
    const groups = activeInventory(
      'bot',
      [
        session,
        { ...session, status: 'hibernated', agent_version: 'missing' },
        { ...session, agent: 'another' },
        ...['completed', 'failed', 'cancelled', 'expired'].map((status) => ({ ...session, status })),
      ],
      [agent],
    )
    expect(groups).toHaveLength(2)
    expect(groups[0].count).toBe(1)
    expect(groups[1]).toMatchObject({ known: false, hibernated: 1 })
  })
  it('models candidate sessions retained across rollback', () => {
    const r = waves(
      { ...base, max_concurrent_sessions: 3 },
      { ...base, max_concurrent_sessions: 6 },
      2,
      8,
      2,
    )
    expect(r.baseline.accepted).toBe(1)
    expect(r.candidate.accepted).toBe(4)
    expect(r.rollback).toMatchObject({ active: 6, accepted: 0, blocked: 2, over: 3 })
  })
  it('keeps unknown template size separate from zero', () =>
    expect(capacity(base, 70, 4)).toMatchObject({
      headroom: null,
      accepted: 4,
      memory: null,
      cpu: null,
      gpu: '0',
    }))
  it('includes a replenished warm pool', () =>
    expect(
      capacity({ ...base, warm_pool_size: 2, resources: { vcpus: 4, memory_mib: 128 } }, 1, 3),
    ).toMatchObject({ cells: '5', cpu: '20', memory: '640' }))
  it('models device requests only for accepted starts', () =>
    expect(capacity({ ...base, gpus: 2, max_concurrent_sessions: 2 }, 1, 4).gpu).toBe('2'))
  it.each(['-1', '100000', '1.5', '', 'NaN'])('rejects invalid demand %j', (v) =>
    expect(demand(v)).toBeNull(),
  )
})
const record: SkillRecord = {
  name: 'report',
  version: '2',
  digest_sha256: 'hash',
  files: [],
  created_at: '',
}
describe('release skill availability', () => {
  it('checks each name once and keeps historical pins distinct from unavailable versions', async () => {
    let calls = 0
    const rows = await verifyPins(
      { ...base, skills: ['report@1'] },
      { ...base, skills: ['report@2', 'offline@v'] },
      new AbortController().signal,
      async (name) => {
        calls++
        if (name === 'offline') throw Error()
        return { current: record, versions: [{ ...record, version: '1' }] }
      },
    )
    expect(calls).toBe(2)
    expect(rows.map((r) => r.status)).toEqual(['Historical', 'Current', 'Unverified'])
  })
  it('distinguishes missing scope, version and pin', async () => {
    const rows = await verifyPins(
      base,
      { ...base, skills: ['report@2', 'report@3', 'other'] },
      new AbortController().signal,
      async () => ({ current: { ...record, scope: 'team' }, versions: [] }),
    )
    expect(rows.map((r) => r.status)).toEqual(['Scope missing', 'Version absent', 'No exact pin'])
  })
  it('discards late results on cancellation', async () => {
    const c = new AbortController()
    expect(
      await verifyPins(base, { ...base, skills: ['report@2'] }, c.signal, async () => {
        c.abort()
        return { current: record, versions: [] }
      }),
    ).toEqual([])
  })
})
