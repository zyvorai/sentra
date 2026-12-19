// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { expect, it } from 'vitest'
import type { SessionView } from '../api/agents'
import { monitor } from './swarmMonitor'
import { compareRuns, compareVotes } from './swarmComparison'
import { ballotRounds, inspectVotes } from './swarmCouncil'

const roster = ['lead', 'risk', 'cost', 'ops']
function session(agent: string, text = 'plan', quorum = 2) {
  const leader = agent === 'lead'
  const round = leader ? 1 : 2
  return {
    user_id: 'owner', agent, id: agent, agent_version: 'a'.repeat(12), start_policy: 'cold-only', status: 'completed',
    request_id: 'swarm:demo:' + round + ':' + agent,
    input: { agent, round, protocol: 'sentra.swarm.v1', run_id: 'demo', leader: 'lead', peers: roster.filter(n => n !== agent),
      messages: [{ from: leader ? null : 'lead', text, origins: leader ? [] : ['lead'] }],
      council: { phase: leader ? 'propose' : 'vote', revision: 0,
        deployments: Object.fromEntries(roster.map(n => [n, 'a'.repeat(64)])),
        policy: { quorum, must_support: ['risk'], revisions: 1 } } },
  } as SessionView
}
const rows = roster.map(n => session(n))
const view = (items: SessionView[]) => monitor(items, Date.now()).conversations[0]
const batch = ballotRounds(view(rows))[0]
const reply = (id: string, dissenter: string) => Promise.resolve(id === 'lead' ? { proposal: 'plan' } :
  { vote: id === dissenter ? 'challenge' : 'support', reason: 'review' })

it('retains dissent and distinguishes a majority from required support', async () => {
  expect(view(rows).candidate).toBeUndefined()
  expect(await inspectVotes(batch, id => reply(id, 'risk'))).toMatchObject({
    meetsThreshold: false, missing: ['risk'], support: 2,
  })
  expect(await inspectVotes(batch, id => reply(id, 'cost'))).toMatchObject({
    meetsThreshold: true, missing: [], support: 2,
  })
})

it('requires one complete panel with a consistent proposal and policy', () => {
  for (const changed of [session('ops', 'changed'), session('ops', 'plan', 1), session('ops', 'plan', 3),
    { ...session('ops'), status: 'running' }, { ...session('ops'), agent_version: 'other' }]) {
    expect(ballotRounds(view([...rows.slice(0, 3), changed]))).toEqual([])
  }
  expect(ballotRounds(view(rows.slice(0, 3)))).toEqual([])
})

it('rejects a mismatched leader or a malformed ballot without displaying partial results', async () => {
  await expect(inspectVotes(batch, async () => ({ proposal: 'other' }))).rejects.toThrow()
  for (const invalid of [{ vote: 'support', reason: '' }, { vote: 'support', reason: 'a', from: 'lead' },
    { vote: 'challenge', reason: 'x'.repeat(2049) }, { vote: 'yes', reason: 'x' }]) {
    await expect(inspectVotes(batch, async id => id === 'risk' ? invalid : reply(id, 'none'))).rejects.toThrow()
  }
})

it('compares completed council thresholds without retaining reasons and fails on incomplete reads', async () => {
  const first = view(rows)
  const second = view(roster.map(n => session(n, 'plan', 3)))
  second.key = 'other'
  second.runId = 'other'
  for (const turn of second.turns) turn.id = 'other-' + turn.id
  expect(compareRuns(first, second).flags.reviewPolicyChanged).toBe(true)
  const result = await compareVotes(first, second, id => reply(id.replace('other-', ''), 'cost'))
  expect(result.before[0]).toMatchObject({ outcome: 'supported', approvals: 2, challenges: 1 })
  expect(result.after[0]).toMatchObject({ outcome: 'threshold missed', approvals: 2 })
  expect(JSON.stringify(result)).not.toContain('review')
  await expect(compareVotes(first, second, id => id.startsWith('other-') ?
    Promise.reject(new Error('missing')) : reply(id, 'cost'))).rejects.toThrow('missing')
})
