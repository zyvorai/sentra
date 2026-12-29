// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { describe, it, expect } from 'vitest'
import { budgetView, emptyForm, formOf, specOf, takenAgents } from './projects'
import type { Project } from '../api/agentGateway'

const project = (over: Partial<Project> = {}): Project => ({
  id: 'p1', name: 'Support', description: '', owner: 'ana', agents: ['triage', 'writer'], steward: 'triage',
  budget: { max_tool_calls: 100, resets: 'daily' }, used_tool_calls: 10, remaining_tool_calls: 90,
  window_start: '', created_at: '', updated_at: '', ...over,
})

describe('budgetView', () => {
  it('says there is no budget when there is none', () => {
    const v = budgetView(project({ budget: null, remaining_tool_calls: null }))
    expect(v).toMatchObject({ tone: 'none', label: 'No budget', fraction: null })
  })

  it('reports use, what is left and the reset rule, with a word for the state', () => {
    const v = budgetView(project())
    expect(v).toMatchObject({ tone: 'ok', label: 'Within budget', fraction: 0.1 })
    expect(v.text).toBe('10 of 100 requests used · 90 left · resets daily')
    expect(budgetView(project({ budget: { max_tool_calls: 100, resets: 'never' } })).text).toContain('never resets')
  })

  it('warns from 80% and marks a spent budget, never showing more than the cap', () => {
    expect(budgetView(project({ used_tool_calls: 80, remaining_tool_calls: 20 })).label).toBe('Near the limit')
    expect(budgetView(project({ used_tool_calls: 79, remaining_tool_calls: 21 })).tone).toBe('ok')
    const spent = budgetView(project({ used_tool_calls: 140, remaining_tool_calls: 0 }))
    expect(spent).toMatchObject({ tone: 'bad', label: 'Reached', fraction: 1 })
    expect(spent.text).toContain('100 of 100')
  })

  it('works out what is left when the server did not say', () => {
    expect(budgetView(project({ remaining_tool_calls: null })).text).toContain('90 left')
  })
})

describe('takenAgents', () => {
  it('names the project each agent is already in, except the one being edited', () => {
    const all = [project(), project({ id: 'p2', name: 'Sales', agents: ['closer'] })]
    expect([...takenAgents(all)]).toEqual([['triage', 'Support'], ['writer', 'Support'], ['closer', 'Sales']])
    expect(takenAgents(all, 'p1').has('triage')).toBe(false)
    expect(takenAgents(all, 'p1').get('closer')).toBe('Sales')
  })
})

describe('specOf', () => {
  const ok = { ...emptyForm('ana'), name: 'Support', agents: ['triage'], steward: 'triage' }

  it('builds the request from a valid form', () => {
    expect(specOf({ ...ok, hasBudget: true, max: '500', resets: 'never' })).toEqual({
      spec: { name: 'Support', description: '', owner: 'ana', agents: ['triage'], steward: 'triage', budget: { max_tool_calls: 500, resets: 'never' },
        members: [], preferred_models: [], branch_strategy: '', allowed_tools: null },
    })
    expect(specOf({ ...ok, steward: '' })).toMatchObject({ spec: { steward: null, budget: null } })
  })

  it('refuses what the server would, with a reason a person can act on', () => {
    for (const [form, why] of [
      [{ name: ' ' }, 'name'],
      [{ name: 'a/b' }, 'letters'],
      [{ name: 'x'.repeat(81) }, 'letters'],
      [{ owner: ' ' }, 'owner'],
      [{ steward: 'stranger' }, 'steward'],
      [{ hasBudget: true, max: '0' }, 'whole number'],
      [{ hasBudget: true, max: '1.5' }, 'whole number'],
      [{ hasBudget: true, max: 'abc' }, 'whole number'],
      [{ hasBudget: true, max: '10000001' }, 'whole number'],
      [{ agents: Array.from({ length: 65 }, (_, i) => 'a' + i), steward: '' }, 'at most 64'],
    ] as const) {
      const r = specOf({ ...ok, ...form })
      expect('error' in r && r.error.toLowerCase()).toContain(why)
    }
  })

  it('keeps members and the Goal settings, and tells no limit from no tools', () => {
    const p = project({ members: [{ user_id: 'kim', role: 'approver' }], preferred_models: ['a', 'b'], branch_strategy: 'from main', allowed_tools: [] })
    expect(specOf(formOf(p))).toMatchObject({ spec: { members: p.members, preferred_models: ['a', 'b'], branch_strategy: 'from main', allowed_tools: [] } })
    expect(specOf({ ...formOf(p), limitTools: false })).toMatchObject({ spec: { allowed_tools: null } })
    const twice = specOf({ ...formOf(p), members: [...formOf(p).members, { user_id: 'kim', role: 'member' }] })
    expect('error' in twice && twice.error).toContain('twice')
  })

  it('round-trips a project through the form', () => {
    const p = project()
    const r = specOf(formOf(p))
    expect(r).toEqual({ spec: { name: 'Support', description: '', owner: 'ana', agents: ['triage', 'writer'], steward: 'triage', budget: { max_tool_calls: 100, resets: 'daily' },
      members: [], preferred_models: [], branch_strategy: '', allowed_tools: null } })
    expect(formOf(project({ budget: null })).hasBudget).toBe(false)
  })
})
