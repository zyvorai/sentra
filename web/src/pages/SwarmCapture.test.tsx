// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import type { SessionView } from '../api/agents'
import { monitor } from '../lib/swarmMonitor'
import { appendTests, captureRun } from '../lib/swarmCapture'
import { blank, network } from '../lib/swarmBuilder'
import { runScenario, serializeScenarios } from '../lib/swarmScenarios'
import SwarmCapture from './SwarmCapture'

const members = ['lead', 'a', 'b']
const msg = (from: string | null, text: string, origins: string[]) => ({ from, text, origins })
function turn(round: number, agent: string, messages: ReturnType<typeof msg>[], state: string | null = null) {
  return {
    agent, id: 'secret-' + agent + round, user_id: 'secret-owner', status: 'completed',
    request_id: 'swarm:secret-run:' + round + ':' + agent, start_policy: 'cold-only',
    input: { protocol: 'sentra.swarm.v1', agent, round, leader: 'lead', run_id: 'secret-run',
      peers: members.filter(n => n !== agent), messages, state },
  } as SessionView
}
const sessions = [
  turn(1, 'lead', [msg(null, 'secret-task', [])]),
  turn(2, 'a', [msg('lead', 'secret-one', ['lead']), msg('lead', 'secret-two', ['lead'])]),
  turn(2, 'b', [msg('lead', 'secret-three', ['lead'])]),
  turn(3, 'lead', [msg('b', 'secret-b', ['lead', 'b']), msg('a', 'secret-a', ['lead', 'a'])], 'secret-state'),
]
const view = (rows = sessions) => monitor(rows, 0).conversations[0]
const send = (to: string, text: string) => ({ to, text })
const replies: Record<string, unknown> = {
  'secret-lead1': { messages: [send('a', 'secret-one'), send('b', 'secret-three'), send('a', 'secret-two')], state: 'secret-state' },
  'secret-a2': { messages: [send('lead', 'secret-a')] },
  'secret-b2': { messages: [send('lead', 'secret-b')] },
  'secret-lead3': { final: 'secret-final' },
}
const read = async (id: string) => replies[id]
const signal = new AbortController().signal

it('groups repeated sends, retains state across idle rounds and replays against changed policies', async () => {
  const test = await captureRun(view(), read, signal)
  expect(test.steps[0]).toEqual({ finish: false, retain: ['lead'], messages: [
    { from: 'lead', to: 'a', count: 2 }, { from: 'lead', to: 'b', count: 1 },
  ] })
  const team = { ...blank, members, leader: 'lead', edges: network(members, 'lead', true) }
  expect(runScenario(team, test)).toBeFalsy()
  expect(runScenario({ ...team, edges: ['lead:a'] }, test)).toBeTruthy()
  expect(serializeScenarios([test])).not.toContain('secret')
  const html = renderToStaticMarkup(<SwarmCapture swarm={view()}/>)
  expect(html).toContain('Capture routing test')
  expect(html).not.toContain('secret')
})

it.each([
  { messages: [] },
  { messages: [send('lead', 'changed')] },
  { messages: [send('lead', 'secret-a'), send('lead', 'extra')] },
  { messages: [send('lead', 'secret-a')], state: '☀'.repeat(1400) },
  { messages: [send('lead', 'secret-a')], extra: true },
  { final: 'secret' },
  null,
])('refuses an inconsistent or malformed guest reply %#', async value => {
  await expect(captureRun(view(), async id => id === 'secret-a2' ? value : read(id), signal)).rejects.toThrow('Cannot reconcile')
})

it('checks the order of messages from the same sender and the final reply', async () => {
  const run = structuredClone(view())
  run.turns[1].messages.reverse()
  await expect(captureRun(run, read, signal)).rejects.toThrow()
  await expect(captureRun(view(), async id => id === 'secret-lead3' ? { messages: [] } : read(id), signal)).rejects.toThrow()
})

it('rejects missing origins and unaccounted state', async () => {
  const run = structuredClone(view())
  run.turns[3].messages[0].origins = ['b']
  await expect(captureRun(run, read, signal)).rejects.toThrow()
  const stale = view()
  stale.turns[3].hasState = false
  await expect(captureRun(stale, read, signal)).rejects.toThrow()
})

it('does not read mixed-owner or incomplete histories or cancelled requests', async () => {
  const reader = vi.fn(read)
  for (const rows of [sessions.slice(0, 3), [...sessions.slice(0, 3), { ...sessions[3], user_id: 'other' }]]) {
    await expect(captureRun(view(rows), reader, signal)).rejects.toThrow()
  }
  await expect(captureRun(view(), reader, AbortSignal.abort())).rejects.toThrow()
  expect(reader).not.toHaveBeenCalled()
})

it('aborts outstanding event streams when one fails', async () => {
  const cancelled = vi.fn()
  await expect(captureRun(view(), async (id, s) => {
    if (id === 'secret-a2') throw new Error('unavailable')
    return new Promise((_, reject) => s.addEventListener('abort', () => { cancelled(); reject() }))
  }, signal)).rejects.toThrow('unavailable')
  expect(cancelled).toHaveBeenCalledTimes(3)
})

it('appends atomically and enforces combined limits and unique IDs', async () => {
  const test = await captureRun(view(), read, signal)
  const before = [test]
  expect(appendTests(before, [{ ...test, name: 'another' }])).toHaveLength(2)
  expect(() => appendTests(before, before)).toThrow()
  expect(() => appendTests(before, Array.from({ length: 32 }, (_, i) => ({ ...test, name: String(i) })))).toThrow()
  expect(before).toHaveLength(1)
})
