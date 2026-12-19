// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router'
import { expect, it } from 'vitest'
import type { SessionView } from '../api/agents'
import { monitor, swarmSummary } from '../lib/swarmMonitor'
import SwarmMonitor from './SwarmMonitor'

function fixture(verify = false) {
  const names = ['lead', 'fast', 'slow', 'skip', ...(verify ? ['audit'] : [])]
  const deployments = Object.fromEntries(names.map((name, i) => [name, String(i).repeat(64)]))
  const policy = { max_cost: 87654, max_seconds: 500, min_offers: 2, prefer: 'seconds',
    ...(verify ? { verification: { reviewers: ['audit'], quorum: 1, required: [], revisions: 1 } } : {}) }
  function turn(round: number, phase: string, agent: string, senders: (string | null)[]) {
    const offers = [
      { agent: 'fast', status: 'eligible', cost: 76543, seconds: 90 },
      { agent: 'slow', status: 'eligible', cost: 120, seconds: 200 },
      { agent: 'skip', status: 'declined' },
    ]
    return {
      id: agent + round, request_id: 'swarm:trial:' + round + ':' + agent, agent, user_id: 'owner',
      start_policy: 'cold-only', status: 'completed', agent_version: deployments[agent].slice(0, 12),
      created_at: '', updated_at: '', sandbox_id: '', last_event_seq: 1,
      input: { protocol: 'sentra.swarm.v1', run_id: 'trial', round, agent, leader: 'lead',
        peers: names.filter(n => n !== agent), state: 'private-state',
        dispatch: { phase, selected: round < 3 ? null : 'fast', deployments, policy,
          ...(verify ? { revision: round >= 7 ? 1 : 0 } : {}) },
        messages: senders.map((from, i) => ({ from, origins: from ? [from] : [],
          text: round === 3 ? JSON.stringify(offers[i]) : 'private-content' })) },
    } satisfies SessionView
  }
  return [turn(1, 'brief', 'lead', [null]), turn(2, 'quote', 'fast', ['lead']),
    turn(2, 'quote', 'slow', ['lead']), turn(2, 'quote', 'skip', ['lead']),
    turn(3, 'award', 'lead', ['fast', 'slow', 'skip']), turn(4, 'work', 'fast', ['lead']),
    turn(5, 'review', 'lead', ['fast']), ...(verify ? [
      turn(6, 'verify', 'audit', Array(4).fill('lead')), turn(7, 'revise', 'lead', ['audit']),
      turn(8, 'verify', 'audit', Array(4).fill('lead'))] : [])]
}

const view = (rows: SessionView[]) => monitor(rows, 0).conversations[0]
const html = (rows: SessionView[]) => renderToStaticMarkup(
  <MemoryRouter><SwarmMonitor sessions={rows} now={0}/></MemoryRouter>)

it('reconstructs the award independently of inventory order and hides prices by default', () => {
  const rows = fixture().reverse()
  const swarm = view(rows)
  expect(swarm.warnings).toEqual([])
  const selection = swarm.dispatch?.selection
  expect(selection?.winner).toBe('fast')
  expect(selection?.metric).toBe('seconds')
  expect(selection?.rows.map(r => r.status)).toEqual(['Selected', 'Eligible', 'Declined'])
  const markup = html(rows)
  expect(markup).toContain('Compare recorded quotes')
  expect(markup).toContain('Reveal leader answer')
  for (const secret of ['76543', '87654', 'private-content', 'private-state']) expect(markup).not.toContain(secret)
})

it('never infers a decision from quotes alone or reveals a pending verification answer', () => {
  const rows = fixture(true)
  expect(view(rows.slice(0, 4)).dispatch?.selection).toBeUndefined()
  expect(html(rows.slice(0, 4))).toContain('No award is visible')
  for (const length of [7, 8, 9, 10]) {
    const swarm = view(rows.slice(0, length))
    expect(swarm.warnings).toEqual([])
    expect(swarm.candidate).toBeUndefined()
    expect(html(rows.slice(0, length))).not.toContain('Reveal leader answer')
  }
  const summary = swarmSummary(view(rows))
  expect(summary.dispatch).toEqual({ workers: 3, reviewers: 1, corrections: 1, eligible: 2 })
  for (const hidden of ['fast', 'slow', 'owner', 'trial', '76543', 'private']) {
    expect(JSON.stringify(summary)).not.toContain(hidden)
  }
})

it('fails closed on inconsistent awards, route drift, wrong participants and malformed offers', () => {
  for (const mutate of [
    (rows: ReturnType<typeof fixture>) => { rows[4].input.dispatch.selected = 'slow' },
    (rows: ReturnType<typeof fixture>) => { rows[5].input.dispatch.phase = 'verify' },
    (rows: ReturnType<typeof fixture>) => { rows[4].input.messages.pop() },
    (rows: ReturnType<typeof fixture>) => { rows[4].input.messages[0].text = '{' },
    (rows: ReturnType<typeof fixture>) => { rows[4].input.messages[0].text = rows[4].input.messages[1].text },
    (rows: ReturnType<typeof fixture>) => { rows[2].input.peers.pop() },
    (rows: ReturnType<typeof fixture>) => { rows[2].agent_version = 'wrong' },
    (rows: ReturnType<typeof fixture>) => { rows[2].input.dispatch.policy = { ...rows[2].input.dispatch.policy, max_cost: 1 } },
    (rows: ReturnType<typeof fixture>) => { rows[1].input.messages[0].from = 'slow' },
    (rows: ReturnType<typeof fixture>) => { rows.splice(3, 1) },
  ]) {
    const rows = fixture()
    mutate(rows)
    const swarm = view(rows)
    expect(swarm.status).toBe('Check history')
    expect(swarm.dispatch).toBeUndefined()
    expect(swarm.candidate).toBeUndefined()
  }
})

it('checks claimed eligibility and recalculates the selected worker', () => {
  for (const change of [{ status: 'too_slow' }, { seconds: 300 }, { seconds: true }, { cost: -1 }]) {
    const rows = fixture()
    const message = rows[4].input.messages[0]
    message.text = JSON.stringify({ ...JSON.parse(message.text), ...change })
    expect(view(rows).dispatch).toBeUndefined()
  }
})
