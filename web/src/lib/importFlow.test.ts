// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { describe, it, expect } from 'vitest'
import { grantSentences, needsCare, sourceProblem, summariseLibrary } from './importFlow'
import type { LibraryPreview, TemplatePreview } from '../api/agents'

const sha = 'a'.repeat(40)

describe('sourceProblem', () => {
  it('accepts owner/repo with a full lower-case commit', () => {
    expect(sourceProblem('acme/agent-templates', sha)).toBeNull()
    expect(sourceProblem(' acme/a.b_c ', ' ' + sha + ' ')).toBeNull()
  })
  it('refuses what the server refuses, saying why', () => {
    for (const [repo, commit, why] of [
      ['acme', sha, 'owner/repo'], ['a/b/c', sha, 'owner/repo'], ['/b', sha, 'owner/repo'],
      ['-a/b', sha, 'owner'], ['a b/c', sha, 'owner'], ['a/..', sha, 'name'], ['a/b c', sha, 'name'],
      ['a/b', 'main', '40-character'], ['a/b', 'abc1234', '40-character'], ['a/b', 'A'.repeat(40), '40-character'], ['a/b', 'g'.repeat(40), '40-character'],
    ]) expect(sourceProblem(repo, commit)).toContain(why)
  })
})

const preview = (grants: Partial<TemplatePreview['grants']> = {}): TemplatePreview => ({
  repo: 'a/b', commit: sha, path: '', name: 't', digest: 'd', manifest: {} as never, bundle_bytes: 10, files: [],
  grants: { runtime: 'node22', credentials: [], egress_allow_hosts: [], identity_hosts: [], may_call: null, ...grants },
})

describe('grantSentences', () => {
  it('says plainly when the template asks for nothing', () => {
    const s = grantSentences(preview({ may_call: [] }))
    expect(s).toEqual(['Runs in the node22 runtime.', 'Uses no credentials.', 'Cannot reach any outside host.',
      'Is not signed in to any host.', 'Cannot reach private networks.', 'May not call other agents.'])
    expect(needsCare(preview())).toBe(false)
  })
  it('names every credential, host and agent it would be given', () => {
    const p = preview({ credentials: ['GITHUB_TOKEN'], egress_allow_hosts: ['api.github.com', 'x.io'], identity_hosts: ['api.github.com'], allow_private_networks: true, may_call: ['writer'] })
    const s = grantSentences(p).join(' ')
    expect(s).toContain('GITHUB_TOKEN')
    expect(s).toContain('api.github.com, x.io')
    expect(s).toContain('May reach private networks.')
    expect(s).toContain('May call these agents: writer.')
    expect(needsCare(p)).toBe(true)
    expect(needsCare(preview({ allow_private_networks: true }))).toBe(true)
  })
})

describe('summariseLibrary', () => {
  const skill = (name: string, status: 'new' | 'unchanged' | 'conflict', executable: string[] = []) =>
    ({ name, version: 'v', status, description: null, files: 1, executable })
  const lib = (skills: LibraryPreview['skills']): LibraryPreview => ({ repo: 'a/b', commit: sha, path: '', prefix: '', scope: null, digest: 'd', conflicts: 0, skills })
  it('counts each state and blocks on any conflict', () => {
    const s = summariseLibrary(lib([skill('a', 'new', ['run.sh']), skill('b', 'unchanged'), skill('c', 'conflict')]))
    expect(s).toMatchObject({ fresh: 1, unchanged: 1, conflicts: 1, executables: 1, blocked: true })
    expect(s.text).toBe('1 new, 1 unchanged, 1 in conflict, 1 executable file')
  })
  it('does not block a clean import', () => {
    const s = summariseLibrary(lib([skill('a', 'new'), skill('b', 'new')]))
    expect(s.blocked).toBe(false)
    expect(s.text).toBe('2 new, 0 unchanged, 0 in conflict')
  })
})
