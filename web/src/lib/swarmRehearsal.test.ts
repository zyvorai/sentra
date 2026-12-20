// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { expect, it } from 'vitest'
import { blank, network, preset, verifiedPreset } from './swarmBuilder'
import { cutoverSteps, emptyStep, rehearse, rehearsalCounts, type Step } from './swarmRehearsal'

const members = ['a', 'b', 'c', 'd']
const team = { ...blank, leader: 'a', members, edges: network(members, 'a', true) }
const finish = { ...emptyStep, finish: true }
function send(from: string, to: string, count = 1): Step {
  return { ...emptyStep, messages: [{ from, to, count }] }
}

it('models the cutover conversation with the SDK workload and a merged final inbox', () => {
  const result = rehearse(preset(false), cutoverSteps())
  expect(result.errors).toEqual([])
  expect(result.finished).toBe(true)
  expect(result.frames.map(f => f.usage.sessions)).toEqual([1, 3, 5, 6])
  expect(result.frames.map(f => f.usage.messages)).toEqual([0, 2, 4, 6])
  expect(result.frames[3].turns).toEqual([{ agent: 'swarm-lead', received: 2,
    remembered: [], origins: ['swarm-copy', 'swarm-gate', 'swarm-lead'] }])
  expect(JSON.stringify(rehearsalCounts(result))).not.toContain('swarm-')
})

it('blocks an indirect disclosure even with a direct sender permission', () => {
  const draft = { ...team, edges: team.edges.filter(e => e !== 'b:d') }
  const path = [send('a', 'b'), send('b', 'c'), send('c', 'd')]
  const result = rehearse(draft, path)
  expect(result.errors).toEqual(['c cannot forward to d. Missing upstream permission b → d.'])
  expect(result.frames).toHaveLength(3)
  expect(rehearse(team, path).errors).toEqual([])
  expect(JSON.stringify(rehearsalCounts(result))).not.toContain('permission')
})

it('retains origins during idle rounds and drops them only after a fresh stateless turn', () => {
  const draft = { ...team, edges: team.edges.filter(e => e !== 'b:d') }
  // c hears from b while a also sends to d. Only d then returns to a.
  const start = [
    { ...emptyStep, messages: [...send('a', 'b').messages, ...send('a', 'd').messages] },
    { ...emptyStep, messages: [...send('b', 'c').messages, ...send('d', 'a').messages] },
    { ...emptyStep, retain: ['c'], messages: send('a', 'd').messages },
    send('d', 'a'), send('a', 'c'),
  ]
  const active = rehearse(draft, start)
  expect(active.frames.at(-1)?.turns[0].remembered).toEqual(['a', 'b', 'c'])
  expect(rehearse(draft, [...start, send('c', 'd')]).errors[0]).toContain('b → d')
  const next = rehearse(draft, [...start, send('c', 'a'), send('a', 'c')])
  expect(next.frames.at(-1)?.turns[0].remembered).toEqual([])
  expect(next.frames.at(-1)?.turns[0].origins).toContain('b')
  const without = start.map(s => ({ ...s, retain: [] }))
  expect(rehearse(draft, [...without, send('c', 'd')]).errors).toEqual([])
})

it('combines recipient capacity across senders and rejects an entire invalid round', () => {
  const first = { ...emptyStep, messages: [...send('a', 'b').messages, ...send('a', 'c').messages] }
  const replies = (n: number) => ({ ...emptyStep,
    messages: [...send('b', 'a', 8).messages, ...send('c', 'a', n).messages] })
  expect(rehearse(team, [first, replies(8), finish]).finished).toBe(true)
  const overflow = rehearse(team, [first, replies(9)])
  expect(overflow.errors[0]).toContain('16 messages')
  expect(overflow.frames).toHaveLength(2)
  expect(overflow.frames[1].usage.messages).toBe(2)
})

it('enforces the three workload limits at their exact boundaries', () => {
  const draft = preset(false)
  for (const key of ['max_rounds', 'max_sessions', 'max_messages'] as const) {
    const budget = { ...draft.budget, [key]: draft.budget[key] - 1 }
    expect(rehearse({ ...draft, budget }, cutoverSteps()).errors[0]).toContain('limit exceeded')
    expect(rehearse({ ...draft, budget: { ...budget, [key]: NaN } }, []).frames).toEqual([])
  }
})

it('rejects invalid participants, inactive leaders, contradictory endings and malformed counts', () => {
  for (const steps of [[emptyStep], [send('a', 'a')], [send('a', 'unknown')], [send('b', 'c')],
    [send('a', 'b'), finish], [finish, finish], [{ ...send('a', 'b'), finish: true }],
    [{ ...send('a', 'b'), retain: ['c'] }], ...[0, -1, 1.5, NaN, 17].map(n => [send('a', 'b', n)])]) {
    expect(rehearse(team, steps).errors.length).toBeGreaterThan(0)
  }
  expect(rehearse(verifiedPreset(), []).errors).toHaveLength(1)
  expect(rehearse(preset(true), []).errors).toHaveLength(1)
})
