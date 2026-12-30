// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { describe, it, expect } from 'vitest'
import type { SkillGate, SkillRecord } from '../api/agents'
import { scoreLines, searchSkills } from './skillCatalog'

const skill = (name: string, extra: Partial<SkillRecord> = {}): SkillRecord => ({
  name, version: 'v', digest_sha256: 'd', files: [], created_at: '', ...extra,
})

describe('searchSkills', () => {
  const all = [skill('notes', { description: 'Meeting minutes' }), skill('deploy', { scope: 'prod' })]
  it('matches name, description or scope, and everything when empty', () => {
    expect(searchSkills(all, ' ').length).toBe(2)
    expect(searchSkills(all, 'MINUTES').map(s => s.name)).toEqual(['notes'])
    expect(searchSkills(all, 'prod').map(s => s.name)).toEqual(['deploy'])
    expect(searchSkills(all, 'zzz')).toEqual([])
  })
})

describe('scoreLines', () => {
  it('says how each agent did before and with the version', () => {
    const score = (quality: number) => ({ passed: 0, total: 1, errors: 0, quality, cost: 0 })
    const gate: SkillGate = {
      id: 'g', skill: 's', version: 'v', state: 'held', started_at: '',
      agents: [{ agent: 'bot', baseline_version: 'a', candidate_version: 'b', evals: [{ eval: 'golden', baseline: score(100), candidate: score(33.4) }] }],
    }
    expect(scoreLines(gate)).toEqual(['bot · golden: 100% before, 33% with this version'])
  })
})
