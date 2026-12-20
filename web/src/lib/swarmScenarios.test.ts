// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { expect, it } from 'vitest'
import { blank, network, preset } from './swarmBuilder'
import { cutoverSteps, emptyStep } from './swarmRehearsal'
import { capture, parseScenarios, runScenario, serializeScenarios } from './swarmScenarios'

const members = ['lead', 'one', 'two', 'three']
const full = { ...blank, members, leader: 'lead', edges: network(members, 'lead', true) }
const team = { ...full, edges: full.edges.filter(e => e !== 'one:three') }
const send = (from: string, to: string) => ({ ...emptyStep, messages: [{ from, to, count: 1 }] })
const steps = [send('lead', 'one'), send('one', 'two'), send('two', 'three')]
const denied = capture(team, steps, 'block-forwarding')
const cutover = capture(preset(false), cutoverSteps(), 'cutover')

it('round trips both completion and specific denial tests', () => {
  const text = serializeScenarios([denied, cutover])
  expect(parseScenarios(text)).toEqual([denied, cutover])
  expect(denied.deniedBy).toEqual(['one'])
  expect(runScenario(team, denied)).toBeNull()
  expect(runScenario(preset(false), cutover)).toBeNull()
  for (const field of ['budget', 'savedPins', 'text', 'token']) expect(text).not.toContain(field)
})

it('fails on newly allowed forwarding, earlier blocks and changes in missing origins', () => {
  expect(runScenario(full, denied)).not.toBeNull()
  for (const edge of ['one:two', 'two:three', 'lead:one']) {
    expect(runScenario({ ...team, edges: team.edges.filter(e => e !== edge) }, denied)).not.toBeNull()
  }
  expect(runScenario({ ...team, budget: { ...team.budget, max_messages: 2 } }, denied)).not.toBeNull()
  expect(runScenario({ ...team, members: members.slice(0, -1) }, denied)).not.toBeNull()
  expect(runScenario({ ...team, leader: 'two' }, denied)).not.toBeNull()
  expect(runScenario({ ...team, council: true }, denied)).not.toBeNull()
})

it('checks exact origin sets even when more than one permission is missing', () => {
  const stricter = { ...team, edges: team.edges.filter(e => e !== 'two:three') }
  const two = capture(stricter, steps, 'both')
  expect(two.deniedBy).toEqual(['one', 'two'])
  expect(runScenario(team, two)).not.toBeNull()
  expect(runScenario(stricter, two)).toBeNull()
})

it('catches route and workload regressions without mutating the saved test', () => {
  const draft = preset(false)
  const before = serializeScenarios([cutover])
  expect(runScenario({ ...draft, edges: network(draft.members, draft.leader, false) }, cutover)).toContain('disabled')
  expect(runScenario({ ...draft, budget: { ...draft.budget, max_sessions: 5 } }, cutover)).toContain('Session limit')
  expect(serializeScenarios([cutover])).toBe(before)
})

it('refuses unfinished and ambiguous tests or malformed fixtures', () => {
  expect(() => capture(team, steps.slice(0, 2), 'partial')).toThrow()
  expect(() => capture(full, steps, 'allowed')).toThrow()
  expect(() => capture(team, [...steps, send('three', 'lead')], 'extra')).toThrow()
  const text = serializeScenarios([denied])
  for (const raw of [
    text.replace('"count":1', '"count":1,"count":2'),
    text.replace('"count":1', '"count":1,"text":"private"'),
    text.replace('"count":1', '"count":1.0'),
    text.replace('"count":1', '"count":17'),
    text.replace('"from":"lead"', '"from":"one"'),
    text.replace('"retain":[]', '"retain":["missing"]'),
    text.replace('block-forwarding', 'spaces rejected'),
    text.replace('"deniedBy":["one"]', '"deniedBy":["three"]'),
    text.replace('route-tests.v1', 'route-tests.v2'),
    serializeScenarios([]), serializeScenarios([denied, denied]),
    serializeScenarios(Array.from({ length: 33 }, (_, i) => ({ ...denied, name: 'test-' + i }))),
  ]) expect(() => parseScenarios(raw)).toThrow()
})
