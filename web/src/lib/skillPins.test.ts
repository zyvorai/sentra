// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { describe, it, expect } from 'vitest'
import type { SkillRecord, AgentRecord } from '../api/agents'
import {
  changes,
  dependencies,
  findSkills,
  inventory,
  mount,
  pin,
  replacePin,
  selectionProblems,
} from './skillPins'
import { plan, defaults, type Deployment } from './deploymentPlan'
const source: SkillRecord = {
  name: 'report',
  version: 'v1',
  scope: 'team',
  digest_sha256: 'abc',
  created_at: '',
  files: [
    { path: 'SKILL.md', size: 10, executable: false },
    { path: 'bin/generate', size: 12, executable: true },
  ],
}
const current: SkillRecord = {
  ...source,
  version: 'v2',
  scope: null,
  files: [
    { path: 'SKILL.md', size: 10, executable: false },
    { path: 'bin/generate', size: 12, executable: false },
    { path: 'extra', size: 8, executable: false },
  ],
}
const other = { ...current, name: 'other' }
const d: Deployment = {
  name: 'bot',
  compute: defaults,
  template: 'node',
  credentials: [],
  egressHosts: [],
  allowPrivateNetworks: false,
  admin: true,
  perUserHome: true,
  runtimePort: '8080',
  ttlSeconds: '',
  idleHibernateSeconds: '',
  maxConcurrentSessions: '',
  warmPoolSize: '0',
}
describe('skill deployment', () => {
  it('defaults to no skill fields', () => {
    const manifest = plan(d).manifest!
    expect(manifest).not.toHaveProperty('skill_scope')
    expect(manifest).not.toHaveProperty('skills')
  })
  it('passes exact pins and trims the agent scope without assuming equality to skill scope', () => {
    expect(plan({ ...d, skills: [source, other], skillScope: ' staff ' }).manifest).toMatchObject({
      skills: ['report@v1', 'other@v2'],
      skill_scope: 'staff',
    })
  })
  it('does not send leftover scope with base skills', () =>
    expect(plan({ ...d, skills: [current], skillScope: 'previous' }).manifest).not.toHaveProperty(
      'skill_scope',
    ))
  it('requires a scope for historical scoped versions', () =>
    expect(plan({ ...d, skills: [source], skillScope: ' ' }).manifest).toBeNull())
  it('rejects multiple versions of a name', () =>
    expect(selectionProblems([source, current], 'staff')).toHaveLength(1))
  it('rejects ambiguous references', () =>
    expect(selectionProblems([{ ...current, name: 'a@b' }], '')).toHaveLength(1))
  it('matches the runtime limit', () => {
    const records = Array.from({ length: 16 }, (_, i) => ({ ...current, name: 'a' + i }))
    expect(selectionProblems(records, '')).toEqual([])
    expect(selectionProblems([...records, other], '')).toHaveLength(1)
  })
  it('replaces in place while preserving other choices', () => {
    const list = [source, other]
    expect(replacePin(list, current)).toEqual([current, other])
    expect(pin(list[0])).toBe('report@v1')
    expect(replacePin([], source)).toEqual([source])
  })
  it('uses version-specific mount paths', () => {
    expect(mount(source)).toBe('/opt/zyvor/skills-scoped/report')
    expect(mount(current)).toBe('/opt/zyvor/skills/report')
  })
  it('counts files, permissions and bytes', () =>
    expect(inventory([source, other])).toEqual({ files: 5, executables: 1, bytes: 52, scoped: 1 }))
  it('searches metadata and scoped records', () => {
    expect(findSkills([source, other], 'GENERATE', 'executable')).toEqual([source])
    expect(findSkills([source, other], '', 'base')).toEqual([other])
    expect(findSkills([source, other], 'TEAM', 'scoped')).toEqual([source])
  })
  it('identifies permission changes, additions and removals', () => {
    expect(changes(source, current).map((x) => x.path)).toEqual(['bin/generate', 'extra'])
    expect(changes(current, source)[1].after).toBeUndefined()
    expect(changes(source, { ...source, digest_sha256: 'changed' })).toEqual([])
  })
  it('compares references to the current catalog without assuming a different version is broken', () => {
    const agent: AgentRecord = {
      name: 'bot',
      version: '1',
      created_at: '',
      digest_sha256: '',
      manifest: { template: 't', skills: ['report@v1', 'other@v2', 'missing@1', 'legacy'] },
    }
    expect(
      dependencies([agent], [current, other, { ...current, name: 'legacy' }]).map((r) => r.state),
    ).toEqual(['different', 'current', 'absent', 'unpinned'])
  })
})
