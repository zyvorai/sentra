// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { describe, expect, it } from 'vitest'
import type { EvalRun } from '../api/agentGateway'
import type { AgentRecord } from '../api/agents'
import { diffManifest, previousVersion, scoreTrend, show } from './versionDiff'

const rec = (version: string, created_at: string, manifest: Partial<AgentRecord['manifest']> = {}): AgentRecord => ({
  name: 'a',
  version,
  digest_sha256: version,
  created_at,
  manifest: { template: 't', ...manifest },
})

const run = (version: string, passed: number, of: number, at: string, agent = 'a', status: EvalRun['status'] = 'done'): EvalRun => ({
  id: `${version}-${at}`,
  eval_id: 'e',
  agent,
  agent_version: version,
  status,
  started_at: at,
  total: of,
  results: Array.from({ length: of }, (_, i) => ({ name: `c${i}`, passed: i < passed, cost: 0, checks: [] })),
})

describe('diffManifest', () => {
  it('lists only the fields that changed, by name', () => {
    const d = diffManifest(
      { template: 't', dlp: false, egress_allow_hosts: ['a.com'] },
      { template: 't', dlp: true, egress_allow_hosts: ['a.com', 'b.com'], owner: 'ops' },
    )
    expect(d).toEqual([
      { field: 'dlp', before: 'false', after: 'true' },
      { field: 'egress_allow_hosts', before: 'a.com', after: 'a.com, b.com' },
      { field: 'owner', before: 'not set', after: 'ops' },
    ])
  })

  it('treats identical manifests, and reordered object keys, as no change', () => {
    expect(diffManifest({ template: 't' }, { template: 't' })).toEqual([])
    expect(diffManifest({ template: 't', resources: { vcpus: 1, memory_mib: 512 } }, { template: 't', resources: { memory_mib: 512, vcpus: 1 } })).toEqual([])
  })

  it('shows a removed field and an emptied list', () => {
    const d = diffManifest({ template: 't', owner: 'ops', skills: ['x'] }, { template: 't', skills: [] })
    expect(d).toEqual([
      { field: 'owner', before: 'ops', after: 'not set' },
      { field: 'skills', before: 'x', after: '(empty)' },
    ])
  })

  it('writes values compactly', () => {
    expect(show(undefined)).toBe('not set')
    expect(show({ b: 1, a: 2 })).toBe('{"a":2,"b":1}')
  })
})

describe('previousVersion', () => {
  const items = [rec('c', '2026-03-01T00:00:00Z'), rec('a', '2026-01-01T00:00:00Z'), rec('b', '2026-02-01T00:00:00Z')]
  it('finds the version deployed just before, whatever the order', () => {
    expect(previousVersion(items, 'c')?.version).toBe('b')
    expect(previousVersion(items, 'b')?.version).toBe('a')
  })
  it('is null for the first version and for an unknown one', () => {
    expect(previousVersion(items, 'a')).toBeNull()
    expect(previousVersion(items, 'zzz')).toBeNull()
  })
})

describe('scoreTrend', () => {
  const items = [rec('b', '2026-02-01T00:00:00Z'), rec('a', '2026-01-01T00:00:00Z'), rec('c', '2026-03-01T00:00:00Z')]
  it('uses each version\'s newest finished eval, oldest version first, and skips versions with none', () => {
    const runs = [
      run('a', 1, 2, '2026-01-02T00:00:00Z'),
      run('a', 2, 2, '2026-01-03T00:00:00Z'),
      run('b', 1, 4, '2026-02-02T00:00:00Z'),
      run('c', 0, 2, '2026-03-02T00:00:00Z', 'a', 'running'),
      run('b', 0, 2, '2026-02-02T00:00:00Z', 'other'),
    ]
    expect(scoreTrend(runs, 'a', items).map((p) => [p.version, p.rate])).toEqual([['a', 100], ['b', 25]])
  })
  it('is empty when nothing has been evaluated', () => {
    expect(scoreTrend([], 'a', items)).toEqual([])
  })
})
