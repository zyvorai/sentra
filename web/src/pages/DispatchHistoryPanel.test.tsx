// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router'
import { expect, it } from 'vitest'
import type { SessionView } from '../api/agents'
import { monitor, swarmSummary } from '../lib/swarmMonitor'
import { completeRounds, inspectDispatch, verificationCounts } from '../lib/dispatchBallots'
import { VoteHistory } from './DispatchBallots'
import { compareRuns, compareVotes } from '../lib/swarmComparison'
import { VoteCounts } from './SwarmComparison'
import SwarmMonitor from './SwarmMonitor'

function fixture(verify = false) {
  const names = ['lead', 'fast', 'slow', 'skip', ...(verify ? ['audit'] : [])]
  const deployments = Object.fromEntries(names.map((name, i) => [name, String(i).repeat(64)]))
  const policy = { max_cost: 87654, max_seconds: 500, min_offers: 2, prefer: 'seconds',
    ...(verify ? { verification: { reviewers: ['audit'], quorum: 1, required: ['audit'], revisions: 1 } } : {}) }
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

function history() {
  const rows = fixture(true)
  const task = 'private-content'
  rows[5].input.messages[0].text = 'assignment-value'
  rows[6].input.messages[0].text = 'product-value'
  rows[8].input.messages[0].text = 'private-feedback'
  for (const [i, answer] of [[7, 'draft-value'], [9, 'final-value']] as const) {
    const evidence = [task, 'assignment-value', 'product-value', answer]
    rows[i].input.messages.forEach((m, index) => { m.text = evidence[index] })
  }
  const events = new Map<string, unknown>([
    ['lead3', { assignment: 'assignment-value' }],
    ['fast4', { result: 'product-value' }],
    ['lead5', { final: 'draft-value' }],
    ['audit6', { verdict: 'revise', reason: 'private-feedback' }],
    ['lead7', { final: 'final-value' }],
    ['audit8', { verdict: 'approve', reason: 'private-approval' }],
  ])
  const calls: string[] = []
  const read = async (id: string) => {
    calls.push(id)
    return events.get(id)
  }
  return { rows, events, read, calls }
}

it('checks each evidence packet and feedback before reporting separate vote rounds', async () => {
  const { rows, read, calls } = history()
  expect(html(rows)).toContain('Inspect completed votes')
  expect(html(rows)).not.toContain('private-feedback')
  const reports = await inspectDispatch(view(rows), read)
  expect(calls).toEqual(['lead3', 'fast4', 'lead5', 'audit6', 'lead7', 'audit8'])
  expect(reports.map(r => r.outcome)).toEqual(['revise', 'approved'])
  expect(reports[0].missing).toEqual(['audit'])
  expect(reports[1].missing).toEqual([])
  expect(reports[1].ballots[0].reason).toBe('private-approval')
  const markup = renderToStaticMarkup(<VoteHistory history={reports}/>)
  expect(markup).toContain('Round 6 · Correction requested')
  expect(markup).toContain('Round 8 · Approval threshold met')
  expect(markup).toContain('Export vote counts')
  const counts = JSON.stringify(verificationCounts(reports))
  for (const hidden of ['private-', 'final-value', 'draft-value', 'assignment-value', 'product-value']) {
    expect(markup).not.toContain(hidden)
    expect(counts).not.toContain(hidden)
  }
  for (const name of ['audit', 'lead', 'fast', 'trial', 'owner']) expect(counts).not.toContain(name)
})

it('does not fetch results for an unfinished reviewer or a team without reviewers', async () => {
  const { rows, read, calls } = history()
  const partial: SessionView[] = [...rows.slice(0, 7), { ...rows[7], status: 'running' }]
  for (const sessions of [partial, fixture(), rows.slice(0, 7)]) {
    expect(completeRounds(view(sessions))).toBe(0)
    expect(html(sessions)).not.toContain('Inspect completed votes')
    await expect(inspectDispatch(view(sessions), read)).rejects.toThrow()
  }
  expect(calls).toEqual([])
  const prefix = view([...rows.slice(0, 9), { ...rows[9], status: 'running' }])
  const reports = await inspectDispatch(prefix, read)
  expect(reports.map(r => r.outcome)).toEqual(['revise'])
  expect(calls).not.toContain('audit8')
})

it('refuses a partial report on malformed, missing or contradictory results', async () => {
  for (const [id, value] of [
    ['lead3', { assignment: 'different' }], ['fast4', { result: 'different' }],
    ['lead5', { final: 'draft-value', other: 'extra' }], ['lead7', { final: 'wrong text' }],
    ['audit6', { verdict: 'reject', reason: 'private-feedback' }],
    ['audit6', { verdict: 'revise', reason: 'feedback mismatch' }],
    ['audit8', undefined], ['audit8', { verdict: 'approve', reason: '  ' }],
    ['audit8', { verdict: 'approve', reason: '☕'.repeat(342) }],
    ['audit8', { verdict: 'approve', reason: '\ud800' }],
    ['audit8', { verdict: 'approve', reason: 'ok', reviewer: 'other' }],
    ['audit8', { verdict: 'support', reason: 'ok' }],
  ] as const) {
    const { rows, events, read } = history()
    events.set(id, value)
    await expect(inspectDispatch(view(rows), read)).rejects.toThrow('Cannot reconcile')
  }
})

it('rejects altered reviewer inputs and repeated candidates', async () => {
  for (let i = 0; i < 4; i++) {
    const { rows, read } = history()
    rows[9].input.messages[i].text = 'tampered'
    await expect(inspectDispatch(view(rows), read)).rejects.toThrow()
  }
  const { rows, events, read } = history()
  rows[9].input.messages[3].text = 'draft-value'
  events.set('lead7', { final: 'draft-value' })
  await expect(inspectDispatch(view(rows), read)).rejects.toThrow()
})

it('distinguishes a veto, a terminal correction request and missing mandatory approval', async () => {
  for (const [verdict, outcome] of [['reject', 'rejected'], ['revise', 'limit'], ['abstain', 'mandatory']]) {
    const { rows, events, read } = history()
    events.set('audit8', { verdict, reason: 'sensitive' })
    const report = await inspectDispatch(view(rows), read)
    expect(report[1].outcome).toBe(outcome)
  }
})

it('limits simultaneous event streams and withholds the whole tally on a single failed read', async () => {
  const { rows, read } = history()
  const swarm = view(rows.slice(0, 8))
  const names = Array.from({ length: 9 }, (_, i) => 'reviewer' + i)
  const batch = swarm.rounds[5][1]
  const base = batch[0]
  batch.splice(0, 1, ...names.map(agent => ({ ...base, agent, id: agent })))
  swarm.dispatch!.verification = { reviewers: names, required: [], revisions: 1, quorum: 5 }
  let active = 0
  let peak = 0
  const readMany = async (id: string) => {
    if (!names.includes(id)) return read(id)
    active++
    peak = Math.max(peak, active)
    await Promise.resolve()
    active--
    return { verdict: 'approve', reason: 'ok' }
  }
  const reports = await inspectDispatch(swarm, readMany)
  expect(peak).toBe(4)
  expect(reports[0].approvals).toBe(9)
  await expect(inspectDispatch(swarm, id => id === names[8] ? Promise.reject(new Error('timeout')) :
    readMany(id))).rejects.toThrow('timeout')
})

it('compares verified dispatches without exposing reviewer text or reusing prior votes', async () => {
  const first = history()
  const second = history()
  const baseline = view(first.rows.slice(0, 8))
  const selected = view(second.rows)
  selected.key = 'other'
  selected.runId = 'other'
  selected.turns.forEach(t => { t.id = 'other-' + t.id })
  const report = compareRuns(baseline, selected)
  expect(report.flags.selectionChanged).toBe(false)
  expect(report.metrics.find(m => m.label === 'Corrections started')?.delta).toBe(1)
  const counts = await compareVotes(baseline, selected, id => id.startsWith('other-') ?
    second.read(id.slice(6)) : first.read(id))
  expect(counts.before.map(r => r.outcome)).toEqual(['revise'])
  expect(counts.after.map(r => r.outcome)).toEqual(['revise', 'approved'])
  const html = renderToStaticMarkup(<VoteCounts counts={counts}/>)
  expect(html).toContain('Round 8')
  expect(html).not.toContain('private-')
  expect(JSON.stringify(counts)).not.toContain('audit')
})
