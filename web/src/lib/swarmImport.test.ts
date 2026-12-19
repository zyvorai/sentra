// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { expect, it } from 'vitest'
import { buildTeam, dispatchPreset, network, pinChanges, preset, recheck, roster, verifiedPreset } from './swarmBuilder'
import { importTeam, readTeamFile, teamFileLimit } from './swarmImport'

function inventory(members: string[]) {
  return members.map((name, i) => ({ name, created_at: '', version: i.toString(16).repeat(12),
    digest_sha256: i.toString(16).repeat(64), manifest: { template: 'example', egress_mode: 'deny' as const } }))
}

const team = verifiedPreset()
const agents = inventory(team.members)
const file = recheck(team, agents, agents)
const config = JSON.parse(file)

it('round trips every preset without exporting draft-only pins', async () => {
  for (const draft of [preset(false), preset(true), dispatchPreset(), verifiedPreset()]) {
    const items = inventory(draft.members)
    const saved = recheck(draft, items, items)
    const restored = await readTeamFile(new Blob([saved]))
    expect(restored.savedPins).toEqual(JSON.parse(saved).deployments)
    expect(recheck(restored, items, [...items].reverse())).toBe(saved)
    expect(saved).not.toContain('savedPins')
  }
})

it('restores a full mesh of sixteen agents with long names', () => {
  const members = Array.from({ length: 16 }, (_, i) => i.toString(16).repeat(64))
  const draft = { ...preset(false), members, leader: members[0], edges: network(members, members[0], true) }
  const items = inventory(members)
  const text = recheck(draft, items, items)
  expect(importTeam(text).edges).toHaveLength(240)
})

it('uses SDK defaults for optional fields', () => {
  const { leader, deployments, routes } = config
  const base = { leader, deployments, routes }
  expect(importTeam(JSON.stringify({ ...base, council: {} }))).toMatchObject({
    quorum: 3, revisions: 0, budget: { max_rounds: 8, max_messages: 64, timeout: 300 },
  })
  const dispatch = { max_cost: 0, max_seconds: 60, verification: { reviewers: ['dispatch-verifier'] } }
  expect(importTeam(JSON.stringify({ ...base, dispatch }))).toMatchObject({
    dispatch: { min_offers: 1, prefer: 'cost' }, verification: { quorum: 1, required: [], revisions: 0 },
  })
})

it('rejects unknown keys, escaped duplicate keys and JSON number forms rejected by the CLI', () => {
  for (const raw of [file.replace('{', '{"token":"private",'), file.replace('{', '{"__proto__":{},'),
    file.replace('{', '{"leade\\u0072":"dispatch-lead",'),
    file.replace('"dispatch": {', '"dispatch": {"max_cost": 2,'),
    file.replace('"verification": {', '"verification": {"unexpected": 1,'),
    file.replace('"max_cost": 300', '"max_cost": 3e2'),
    file.replace('"max_cost": 300', '"max_cost": 300.0'),
    file.replace('"max_cost": 300', '"max_cost": null'),
    file.replace('"max_cost": 300', '"max_cost": true'),
    '[]', '[1', 'null', '0', '[[[[[[[[[0]]]]]]]]]']) {
    expect(() => importTeam(raw)).toThrow()
  }
})

it('rejects malformed topology, mixed modes, invalid pins, quorum and budgets', () => {
  const { leader, routes, deployments, dispatch } = config
  for (const patch of [
    { leader: 'missing' }, { council: {} }, { max_rounds: 7 },
    { routes: { ...routes, [leader]: [] } }, { routes: { ...routes, ghost: [] } },
    { routes: { ...routes, [leader]: [leader] } }, { deployments: { ...deployments, [leader]: 42 } },
    { dispatch: { ...dispatch, verification: { reviewers: [leader] } } },
    { dispatch: { ...dispatch, verification: { ...dispatch.verification, quorum: 0 } } },
    { dispatch: { ...dispatch, verification: null } },
  ]) expect(() => importTeam(JSON.stringify({ ...config, ...patch }))).toThrow()
})

it('blocks a changed digest even when version prefixes match and after membership edits', () => {
  const draft = importTeam(file)
  const live = '0'.repeat(12) + 'f'.repeat(52)
  const fresh = [{ ...agents[0], digest_sha256: live }, ...agents.slice(1)]
  expect(pinChanges(draft, fresh)).toEqual([{ name: team.leader, saved: '0'.repeat(64), live }])
  expect(buildTeam(draft, fresh).config).toBeNull()
  expect(() => recheck(draft, agents, fresh)).toThrow()
  const reduced = roster(draft, draft.members.filter(n => n !== draft.leader))
  expect(pinChanges(roster(reduced, draft.members, draft.leader), fresh)).toHaveLength(1)
  const accepted = { ...draft, savedPins: { ...draft.savedPins, [team.leader]: live } }
  expect(JSON.parse(recheck(accepted, fresh, fresh)).deployments[team.leader]).toBe(live)
  expect(() => recheck(accepted, fresh, agents)).toThrow()
})

it('still checks current permissions after restoring a valid file', () => {
  const blocked = [{ ...agents[0], manifest: { ...agents[0].manifest, may_call: [] } }, ...agents.slice(1)]
  const draft = importTeam(file)
  for (const fresh of [blocked, agents.slice(1), [...agents, agents[0]]]) {
    expect(() => recheck(draft, fresh, fresh)).toThrow()
  }
})

it('bounds input bytes and rejects invalid UTF-8', async () => {
  await expect(readTeamFile(new Blob([new Uint8Array([255])]))).rejects.toThrow()
  await expect(readTeamFile(new Blob([' '.repeat(teamFileLimit + 1)]))).rejects.toThrow('128 KiB')
  expect(() => importTeam('☕'.repeat(teamFileLimit / 2))).toThrow('128 KiB')
})
