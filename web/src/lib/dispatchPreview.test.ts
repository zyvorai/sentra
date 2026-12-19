// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { expect, it } from 'vitest'
import { defaultPolicy, dispatchSize, policyErrors, simulate } from './dispatchPreview'
import { buildTeam, dispatchPreset, network, recheck, worstCase } from './swarmBuilder'

const draft = dispatchPreset()
const workers = draft.members.slice(1)
const [economy, express] = workers
const quote = (cost: number, seconds: number) => ({ cost, seconds, declined: false })
const example = new Map([[economy, quote(100, 800)], [express, quote(300, 200)]])
const record = (name: string) => ({ name, created_at: '', version: 'a'.repeat(12),
  digest_sha256: 'a'.repeat(64), manifest: { template: 'example', egress_mode: 'deny' as const } })
const inventory = draft.members.map(record)

it('exports only SDK fields and rechecks route restrictions and pins', () => {
  const policy = { ...defaultPolicy, sample: 'private scenario' }
  const text = recheck({ ...draft, dispatch: policy }, inventory, inventory)
  expect(JSON.parse(text).dispatch).toEqual(defaultPolicy)
  expect(text).not.toContain('private scenario')
  expect(text).not.toContain('council')
  const changed = { ...inventory[0], version: 'b'.repeat(12), digest_sha256: 'b'.repeat(64) }
  expect(() => recheck(draft, inventory, [changed, ...inventory.slice(1)])).toThrow()
  const restricted = { ...inventory[1], manifest: { ...inventory[1].manifest, may_call: [draft.leader] } }
  expect(() => recheck(draft, inventory, [inventory[0], restricted, inventory[2]])).toThrow()
})

it('validates the complete mesh, exclusive mode and every budget boundary', () => {
  expect(buildTeam({ ...draft, council: true }, inventory).config).toBeNull()
  for (const edge of draft.edges) {
    expect(buildTeam({ ...draft, edges: draft.edges.filter(e => e !== edge) }, inventory).config).toBeNull()
  }
  for (let n = 2; n <= 15; n++) {
    const members = Array.from({ length: n + 1 }, (_, i) => 'agent-' + i)
    const team = { ...draft, members, leader: members[0], edges: network(members, members[0], true) }
    const costs = worstCase(team)
    expect(costs).toEqual({ max_rounds: 5, max_sessions: n + 4, max_messages: n * 2 + 2 })
    const agents = members.map(record)
    const budget = { ...team.budget, ...dispatchSize(n) }
    expect(buildTeam({ ...team, budget }, agents).errors).toEqual([])
    for (const key of Object.keys(costs) as (keyof typeof costs)[]) {
      expect(buildTeam({ ...team, budget: { ...budget, [key]: costs[key] - 1 } }, agents).config).toBeNull()
    }
  }
})

it('refuses invalid policy fields and insufficient worker counts', () => {
  for (const patch of [{ max_cost: NaN }, { max_cost: 1e9 + 1 }, { max_seconds: 86401 },
    { min_offers: 3 }, { min_offers: 0 }, { max_seconds: 0 }, { max_cost: 0.5 }]) {
    const dispatch = { ...defaultPolicy, ...patch }
    expect(buildTeam({ ...draft, dispatch }, inventory).config).toBeNull()
    expect(simulate(dispatch, workers, example).winner).toBeNull()
  }
  expect(policyErrors(defaultPolicy, 1)).not.toEqual([])
  expect(policyErrors(defaultPolicy, 16)).not.toEqual([])
})

it('selects by preference and uses both inclusive limits', () => {
  expect(simulate(defaultPolicy, workers, example).winner).toBe(express)
  expect(simulate({ ...defaultPolicy, prefer: 'cost' }, workers, example).winner).toBe(economy)
  const held = simulate({ ...defaultPolicy, max_cost: 299, max_seconds: 799 }, workers, example)
  expect(held.winner).toBeNull()
  expect(held.status.get(express)).toBe('Over budget')
  expect(held.status.get(economy)).toBe('Too slow')
  expect(held.errors).toEqual([])
})

it('uses secondary metric then ASCII names independently of entry order', () => {
  const names = ['a_b', 'a-b']
  const quotes = new Map(names.map(name => [name, quote(0, 1)]))
  expect(simulate(defaultPolicy, names, quotes).winner).toBe('a-b')
  quotes.set('a-b', quote(1, 1))
  expect(simulate(defaultPolicy, names, quotes).winner).toBe('a_b')
  quotes.set('a_b', quote(1, 2))
  expect(simulate({ ...defaultPolicy, prefer: 'cost' }, names, quotes).winner).toBe('a-b')
})

it('distinguishes incomplete quotes from declines and never counts removed workers', () => {
  const policy = { ...defaultPolicy, min_offers: 1 }
  const quotes = new Map(example)
  quotes.delete(express)
  expect(simulate(policy, workers, quotes).errors).not.toEqual([])
  quotes.set(express, quote(0, 0))
  expect(simulate(policy, workers, quotes).winner).toBeNull()
  quotes.set(express, { cost: NaN, seconds: NaN, declined: true })
  quotes.set('removed', quote(0, 1))
  expect(simulate(policy, workers, quotes).winner).toBe(economy)
  expect(simulate(defaultPolicy, workers, quotes).winner).toBeNull()
  expect(simulate(defaultPolicy, workers, quotes).status.get(express)).toBe('Declined')
})
