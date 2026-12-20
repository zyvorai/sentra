// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { expect, it } from 'vitest'
import { buildTeam, network, preset, recheck, verifiedPreset } from './swarmBuilder'
import { draftChanges, draftCounts, draftHistory, initialHistory } from './swarmDraft'
import { importTeam } from './swarmImport'

const team = verifiedPreset()
const loaded = draftHistory(initialHistory, { type: 'replace', draft: team })
const agents = team.members.map((name, i) => ({
  name, version: String(i).repeat(12), digest_sha256: String(i).repeat(64),
  created_at: '', manifest: { template: 'example', egress_mode: 'deny' as const },
}))

it('retains the matching baseline through edits, replacement, undo and redo', () => {
  const edited = { ...team, edges: [] }
  const state = draftHistory(loaded, { type: 'edit', draft: edited })
  const switched = draftHistory(state, { type: 'replace', draft: preset(true) })
  const back = draftHistory(switched, { type: 'undo' })
  expect(back.present).toEqual({ draft: edited, baseline: team })
  expect(draftHistory(back, { type: 'redo' })).toEqual(switched)
  const restored = draftHistory(back, { type: 'restore' })
  expect(restored.present).toEqual(loaded.present)
  expect(restored.future).toHaveLength(0)
  expect(draftHistory(restored, { type: 'undo' }).present).toEqual(back.present)
  expect(draftHistory(restored, { type: 'reset' })).toBe(initialHistory)
})

it('bounds undo depth, preserves the baseline, and drops redo when branching', () => {
  let state = loaded
  for (let n = 1; n <= 100; n++) {
    state = draftHistory(state, { type: 'edit', draft: { ...team, quorum: n } })
  }
  expect(state.past).toHaveLength(50)
  for (let n = 0; n < 60; n++) state = draftHistory(state, { type: 'undo' })
  expect(state.present.draft.quorum).toBe(50)
  expect(state.present.baseline).toBe(team)
  expect(state.future).toHaveLength(50)
  const branch = draftHistory(state, { type: 'edit', draft: { ...team, edges: [] } })
  expect(draftHistory(branch, { type: 'redo' })).toBe(branch)
})

it('compares effective settings independently of selection order and inactive fields', () => {
  const shuffled = { ...team, members: [...team.members].reverse(), edges: [...team.edges].reverse(),
    revisions: 5, required: ['inactive'], quorum: 12 }
  expect(draftChanges(team, shuffled)).toEqual([])
  const base = preset(true)
  const altered = { ...base, required: [], revisions: 0, edges: network(base.members, base.leader, false) }
  const changes = draftChanges(base, altered)
  expect(changes).toContainEqual(expect.objectContaining({ field: 'council-risk', highlight: true, after: 'Optional' }))
  expect(draftCounts(changes)).toMatchObject({ routesDisabled: 2, approvals: 2 })
  expect(draftCounts(draftChanges(altered, base))).toMatchObject({ routesEnabled: 2, highlighted: 2 })
})

it('shows disabled verification, relaxed limits and invalid intermediate inputs', () => {
  const next = { ...team, verification: undefined, dispatch: { ...team.dispatch!, min_offers: 1, max_cost: 8888 },
    budget: { ...team.budget, max_sessions: 25, timeout: NaN } }
  const rows = draftChanges(team, next)
  expect(rows).toContainEqual(expect.objectContaining({ field: 'Coordination', before: 'Verified dispatch', after: 'Dispatch' }))
  expect(rows).toContainEqual(expect.objectContaining({ field: 'Timeout in seconds', after: 'Unset' }))
  for (const field of ['Minimum offers', 'Cost ceiling', 'Sessions', 'Approvals required']) {
    expect(rows.find(r => r.field === field)?.highlight).toBe(true)
  }
  expect(buildTeam(next, agents).config).toBeNull()
})

it('undo and restore cannot bypass deployment drift checks or mutate saved pins', () => {
  const original = importTeam(recheck(team, agents, agents))
  const start = draftHistory(initialHistory, { type: 'replace', draft: original })
  const live = '0'.repeat(12) + 'a'.repeat(52)
  const fresh = [{ ...agents[0], digest_sha256: live }, ...agents.slice(1)]
  const updated = { ...original, savedPins: { ...original.savedPins, [team.leader]: live } }
  const accepted = draftHistory(start, { type: 'edit', draft: updated })
  expect(draftChanges(original, updated)).toEqual([{ group: 'Deployment pins', field: team.leader,
    before: '0'.repeat(64), after: live, highlight: true }])
  expect(buildTeam(updated, fresh).config).not.toBeNull()
  for (const type of ['restore', 'undo'] as const) {
    const { draft } = draftHistory(accepted, { type }).present
    expect(() => recheck(draft, fresh, fresh)).toThrow()
    expect(draft.savedPins![team.leader]).toBe('0'.repeat(64))
  }
})

it('omits names, routes, digests and field values from aggregate reports', () => {
  const original = importTeam(recheck(team, agents, agents))
  const next = { ...original, savedPins: { ...original.savedPins, [team.leader]: 'e'.repeat(64) },
    edges: [], budget: { ...team.budget, timeout: 81234 } }
  const counts = draftCounts(draftChanges(original, next))
  expect(counts).toMatchObject({ acceptedPins: 1, routesDisabled: 12, executionLimits: 1 })
  for (const value of [...team.members, '→', 'eeeeee', '81234']) expect(JSON.stringify(counts)).not.toContain(value)
})
