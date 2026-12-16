// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { describe, it, expect } from 'vitest'
import { allAgents, callRows, problemsByAgent, reportingForest, type TreeNode } from './org'
import type { OrgAgent, OrgView } from '../api/agents'

const a = (name: string, reports_to: string | null = null): OrgAgent => ({ name, version: 'v', role: null, reports_to, owner: null, may_call: null })
const shape = (t: TreeNode[]): unknown => t.map(n => n.reports.length ? { [n.agent.name]: shape(n.reports) } : n.agent.name)

describe('reportingForest', () => {
  it('nests agents under their boss, roots and children sorted', () => {
    const f = reportingForest([a('writer', 'lead'), a('lead'), a('triage', 'lead'), a('solo')])
    expect(shape(f)).toEqual([{ lead: ['triage', 'writer'] }, 'solo'])
  })
  it('treats a boss that is not deployed as no boss', () => {
    expect(shape(reportingForest([a('x', 'ghost')]))).toEqual(['x'])
  })
  it('shows every member of a loop once without recursing forever', () => {
    const f = reportingForest([a('p', 'q'), a('q', 'p'), a('r', 'r')])
    const names = JSON.stringify(shape(f))
    for (const n of ['p', 'q', 'r']) expect(names.split(`"${n}"`).length - 1).toBe(1)
  })
})

describe('org helpers', () => {
  const org: OrgView = {
    departments: [{ name: 'support', agents: [a('triage')] }], unassigned: [a('solo')],
    edges: [{ from: 'triage', to: 'solo' }, { from: 'triage', to: 'ghost' }, { from: 'solo', to: 'triage' }],
    problems: [{ agent: 'triage', problem: 'may call ghost, which is not deployed' }],
  }
  it('lists every agent once', () => expect(allAgents(org).map(x => x.name)).toEqual(['triage', 'solo']))
  it('groups problems by agent', () => expect(problemsByAgent(org).get('triage')).toHaveLength(1))
  it('lists who may call whom and flags callees that are not deployed', () => {
    expect(callRows(org)).toEqual([
      { from: 'solo', to: [{ name: 'triage', deployed: true }] },
      { from: 'triage', to: [{ name: 'ghost', deployed: false }, { name: 'solo', deployed: true }] },
    ])
  })
})
