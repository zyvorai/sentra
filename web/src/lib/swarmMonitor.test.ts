// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { expect, it } from 'vitest'
import type { SessionView } from '../api/agents'
import { monitor, swarmSummary } from './swarmMonitor'

const now = Date.parse('2026-12-19T00:00:00Z')
const names = ['lead', 'copy', 'gate']
function turn(round: number, agent: string, from: (string | null)[], patch: Partial<SessionView> = {}): SessionView {
  const request_id = ['swarm', 'demo', round, agent].join(':')
  return {
    agent, request_id, id: agent + round, user_id: 'alex', status: 'completed', agent_version: 'version',
    start_policy: 'cold-only', last_event_seq: 2, sandbox_id: 'sandbox',
    created_at: new Date(now).toISOString(), updated_at: new Date(now).toISOString(),
    input: {
      protocol: 'sentra.swarm.v1', agent, round, leader: 'lead', run_id: 'demo',
      peers: names.filter(n => n !== agent), state: 'private-state',
      messages: from.map(sender => ({ from: sender, origins: sender ? [sender] : [], text: 'private-message' })),
    }, ...patch,
  }
}

const sessions = [turn(1, 'lead', [null]), turn(2, 'copy', ['lead']), turn(2, 'gate', ['lead']),
  turn(3, 'gate', ['copy']), turn(3, 'copy', ['gate']), turn(4, 'lead', ['gate', 'copy'])]
const view = (runs: SessionView[]) => monitor(runs, now).conversations[0]

it('reconstructs fan-out, peer exchange and fan-in in deterministic order', () => {
  const swarm = view([...sessions].reverse())
  expect(swarm).toEqual(view(sessions))
  expect(swarm.candidate?.id).toBe('lead4')
  expect(swarm.routes).toHaveLength(6)
  expect(swarm.rounds.map(([, turns]) => turns.length)).toEqual([1, 2, 2, 1])
  expect(swarm.warnings).toEqual([])
  expect(swarm.status).toBe('Turns ended')
  expect(JSON.stringify(swarm)).not.toContain('private-state')
})

it('isolates owners even when the run ID is reused', () => {
  const other = sessions.map(row => ({ ...row, id: row.id + '2', user_id: 'bob' }))
  const { conversations } = monitor([...other, ...sessions], now)
  expect(conversations.map(s => s.owner)).toEqual(['alex', 'bob'])
  expect(conversations.every(s => s.count === 6)).toBe(true)
})

it('rejects invalid envelopes and ignores unrelated sessions', () => {
  const row = sessions[1]
  const input = row.input as object
  const invalid = [{ agent: 'other' }, { round: 1 }, { peers: ['copy'] }, { messages: [] },
    { messages: [{ from: 'lead', origins: [], text: 'spoofed' }] },
    { messages: [{ from: 'lead', origins: ['lead'], text: '☕'.repeat(2000) }] }]
  const data = monitor([...invalid.map(p => ({ ...row, input: { ...input, ...p } })),
    { ...row, request_id: 'ordinary' }, { ...row, user_id: null }], now)
  expect(data.ignored).toBe(invalid.length + 1)
  expect(data.conversations).toHaveLength(0)
})

it('detects holes, duplicate seats and version changes before allowing a final read', () => {
  for (const rows of [sessions.slice(1), [...sessions, sessions[2]],
    [...sessions.slice(0, 5), { ...sessions[5], agent_version: 'drift' }]]) {
    expect(view(rows).status).toBe('Check history')
    expect(view(rows).candidate).toBeUndefined()
  }
})

it('flags deliveries unsupported by the prior visible peer list', () => {
  const first = sessions[0]
  const data = view([{ ...first, input: { ...first.input as object, peers: [] } }, sessions[1]])
  expect(data.warnings.join()).toContain('Route cannot be confirmed')
})

it('distinguishes a quiet guest from an overdue or paused guest', () => {
  for (const [state, patch] of [
    ['quiet', { updated_at: new Date(now - 900000).toISOString() }],
    ['waiting', { waiting: true }],
    ['overdue', { waiting: true, expires_at: new Date(now).toISOString() }],
    ['failed', { status: 'failed' }],
  ] as const) {
    const group = view([turn(1, 'lead', [null], { status: 'running', ...patch })])
    expect(group.blockers[0].state).toBe(state)
    expect(group.status).toBe('Needs attention')
    expect(group.candidate).toBeUndefined()
  }
})

it('exports only aggregates, excluding the initial task from peer traffic', () => {
  const summary = swarmSummary(view(sessions))
  expect(summary).toMatchObject({ agents: 3, deliveries: 6, routes: 6 })
  expect(summary.rounds[0].deliveries).toBe(0)
  expect(JSON.stringify(summary)).not.toMatch(/alex|private|demo|copy|gate|lead|sandbox|version/)
})
