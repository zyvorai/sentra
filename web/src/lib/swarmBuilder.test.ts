// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { expect, it } from 'vitest'
import type { AgentRecord } from '../api/agents'
import { buildTeam, network, preset, recheck, roster, worstCase } from './swarmBuilder'

const team = preset(true)
function record(name: string, digit = 'a'): AgentRecord {
  return { name, created_at: '', digest_sha256: digit.repeat(64), version: digit.repeat(12),
    manifest: { template: 'example', egress_mode: 'deny' } }
}
const inventory = team.members.map(name => record(name))

it('exports both example teams without credentials or privileged manifest fields', () => {
  for (const voting of [true, false]) {
    const draft = preset(voting)
    const agents = draft.members.map(name => record(name))
    agents[0].manifest.credentials = ['secret-name']
    const { config, warnings } = buildTeam(draft, agents)
    expect(config?.leader).toBe(draft.leader)
    expect(config?.routes[draft.leader]).toHaveLength(2)
    expect(config?.council?.quorum).toBe(voting ? 2 : undefined)
    expect(warnings).toHaveLength(1)
    expect(JSON.stringify(config)).not.toContain('secret-name')
  }
})

it('rejects stale, malformed, duplicate or missing inventory', () => {
  for (const fresh of [inventory.slice(1), [...inventory, inventory[0]],
    [{ ...inventory[0], version: 'wrong' }, ...inventory.slice(1)],
    [record(team.leader, 'c'), ...inventory.slice(1)]]) {
    expect(() => recheck(team, inventory, fresh)).toThrow()
  }
  expect(JSON.parse(recheck(team, inventory, [...inventory].reverse()))).toEqual(buildTeam(team, inventory).config)
})

it('enforces directional manifest restrictions including explicit empty lists', () => {
  const noCalls = record(team.leader)
  noCalls.manifest.may_call = []
  const blocked = [noCalls, ...inventory.slice(1)]
  expect(buildTeam(team, blocked).config).toBeNull()
  noCalls.manifest.may_call = team.members.slice(1)
  expect(buildTeam(team, blocked).config).not.toBeNull()
  noCalls.manifest.may_call.pop()
  expect(() => recheck(team, inventory, blocked)).toThrow()
})

it('distinguishes a one-shot council from feedback flowing through revisions', () => {
  const edges = network(team.members, team.leader, false)
  expect(edges).toHaveLength(4)
  expect(buildTeam({ ...team, edges }, inventory).config).toBeNull()
  expect(buildTeam({ ...team, edges, revisions: 0 }, inventory).config).not.toBeNull()
  for (const edge of edges) {
    expect(buildTeam({ ...team, revisions: 0, edges: edges.filter(e => e !== edge) }, inventory).config).toBeNull()
  }
})

it('matches exact council resource bounds for all supported sizes and revisions', () => {
  for (let size = 3; size <= 16; size++) {
    for (let revisions = 0; revisions <= 5; revisions++) {
      const members = Array.from({ length: size }, (_, i) => 'a' + i)
      const draft = { ...team, members, revisions, leader: 'a0', required: [], quorum: size - 1,
        edges: network(members, 'a0', true) }
      const costs = worstCase(draft)
      expect(costs.max_messages).toBe((size - 1) * (2 * revisions + 1))
      const agents = members.map(m => record(m))
      const budget = { ...draft.budget, ...costs }
      expect(buildTeam({ ...draft, budget }, agents).errors).toEqual([])
      for (const key of Object.keys(costs) as (keyof typeof costs)[]) {
        expect(buildTeam({ ...draft, budget: { ...budget, [key]: costs[key] - 1 } }, agents).config).toBeNull()
      }
    }
  }
})

it('prunes removed peers, does not auto-authorize new ones and resets voting rules', () => {
  const reduced = roster(team, team.members.slice(0, 2))
  expect(reduced.required).toEqual([])
  expect(reduced.edges).toHaveLength(2)
  const expanded = roster(reduced, [...team.members, 'new'])
  expect(expanded.quorum).toBe(3)
  expect(expanded.edges).toEqual(reduced.edges)
  expect(roster(team, team.members, team.required[0]).required).toEqual([])
})

it('blocks invalid policies, budgets, malformed names and duplicate routes', () => {
  for (const patch of [{ quorum: 1 }, { required: [team.leader] }, { revisions: 6 },
    { budget: { ...team.budget, timeout: NaN } }, { budget: { ...team.budget, concurrency: 17 } },
    { members: [...team.members, 'bad:name'] }, { edges: [...team.edges, team.edges[0]] }]) {
    expect(buildTeam({ ...team, ...patch }, inventory).config).toBeNull()
  }
})
