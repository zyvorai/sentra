// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { expect, it } from 'vitest'
import { panel, previewVotes, verificationErrors, verificationSize, type Vote } from './dispatchVerification'
import { buildTeam, dispatchPreset, recheck, roster, verifiedPreset, workers, worstCase } from './swarmBuilder'

const team = verifiedPreset()
const agents = team.members.map((name, i) => ({
  name, created_at: '', version: String(i).repeat(12), digest_sha256: String(i).repeat(64),
  manifest: { template: 'example', egress_mode: 'deny' as const },
}))
const policy = { ...panel(['a', 'b', 'c']), required: ['a'], quorum: 2, revisions: 1 }

it('exports only the SDK policy and excludes reviewers from bidding', () => {
  const verification = { ...team.verification!, ballots: ['private'] }
  const json = recheck({ ...team, verification }, agents, [...agents].reverse())
  expect(json).not.toContain('private')
  expect(JSON.parse(json).dispatch.verification).toEqual({
    reviewers: ['dispatch-verifier'], required: ['dispatch-verifier'], revisions: 1, quorum: 1,
  })
  expect(workers(team)).toEqual(['dispatch-economy', 'dispatch-express'])
  expect(worstCase(team)).toEqual({ max_rounds: 8, max_sessions: 9, max_messages: 15 })
  expect(buildTeam(dispatchPreset(), agents).config?.dispatch).not.toHaveProperty('verification')
  const single = { ...team, verification: { ...verification, revisions: 0 } }
  expect(buildTeam(single, agents).config?.dispatch?.verification).not.toHaveProperty('revisions')
})

it('does not silently drop verification when the last reviewer leaves or becomes leader', () => {
  const removed = roster(team, team.members.slice(0, -1))
  const promoted = roster(team, team.members, 'dispatch-verifier')
  for (const next of [removed, promoted]) {
    expect(next.verification?.reviewers).toEqual([])
    expect(next.verification?.required).toEqual([])
    expect(buildTeam(next, agents).config).toBeNull()
  }
  expect(panel(['a', 'c', 'd'], policy)).toEqual({ ...policy, reviewers: ['a', 'c', 'd'], quorum: 3 })
})

it('blocks duplicate pins, impossible approval rules and understaffed bidding', () => {
  const shared = agents.map(a => ({ ...a, version: agents[0].version, digest_sha256: agents[0].digest_sha256 }))
  expect(() => recheck(team, agents, shared)).toThrow()
  for (const patch of [{ reviewers: [team.leader] }, { required: [team.leader] },
    { reviewers: ['dispatch-verifier', 'dispatch-verifier'] }, { quorum: 0 },
    { revisions: NaN }, { revisions: 6 }, { revisions: 0.5 }]) {
    expect(buildTeam({ ...team, verification: { ...team.verification!, ...patch } }, agents).config).toBeNull()
  }
  const tooFew = { ...team, verification: panel(team.members.slice(2)) }
  expect(buildTeam(tooFew, agents).errors.join(' ')).toContain('2–15 workers')
  expect(verificationErrors({ ...policy, quorum: 1 }, policy.reviewers, {})).not.toEqual([])
})

it('checks exact budgets for every supported team split and correction limit', () => {
  for (let n = 2; n <= 14; n++) {
    for (let r = 1; r <= 15 - n; r++) {
      for (let k = 0; k <= 5; k++) {
        const p = { ...panel(Array.from({ length: r }, (_, i) => 'r' + i)), revisions: k }
        expect(verificationSize(n, p)).toEqual({
          max_rounds: 6 + 2 * k, max_sessions: n + 4 + r + (1 + r) * k,
          max_messages: 2 * n + 2 + (4 + 5 * k) * r,
        })
      }
    }
  }
  for (const field of ['max_rounds', 'max_sessions', 'max_messages'] as const) {
    const budget = { ...team.budget, [field]: team.budget[field] - 1 }
    expect(buildTeam({ ...team, budget }, agents).config).toBeNull()
  }
})

it('previews rejection, correction limits, required approvals and incomplete votes', () => {
  const check = (votes: Vote[], revision = 0) =>
    previewVotes(policy, new Map(votes.map((vote, i) => [policy.reviewers[i], vote])), revision)
  expect(check(['approve', 'approve'])).toContain('each reviewer')
  expect(check(['approve', 'reject', 'revise'])).toContain('rejected')
  expect(check(['approve', 'approve', 'revise'])).toContain('fresh votes')
  expect(check(['approve', 'approve', 'revise'], 1)).toContain('limit reached')
  expect(check(['abstain', 'approve', 'approve'])).toContain('mandatory')
  expect(check(['approve', 'abstain', 'abstain'])).toContain('too few')
  expect(check(['approve', 'abstain', 'approve'])).toContain('Approved')
})
