// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { blank, network, type Draft } from './swarmBuilder.ts'
import { parseTeamJson, teamFileLimit } from './swarmImport.ts'
import { missingRoutes, rehearse, type Step } from './swarmRehearsal.ts'

export type Scenario = {
  name: string
  leader: string
  steps: Step[]
  // Empty means the leader must finish. Otherwise require exactly these
  // missing origins for the final, single delivery.
  deniedBy: string[]
}
const schema = 'sentra.route-tests.v1'
const id = (v: unknown): v is string =>
  typeof v === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(v) && !v.includes('..')

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('Invalid route test suite')
}

function fields(value: unknown, keys: string[]): asserts value is Record<string, unknown> {
  check(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k)))
}

function names(value: unknown): asserts value is string[] {
  check(Array.isArray(value) && value.length <= 16 && value.every(id) && new Set(value).size === value.length)
}

function participants(test: Scenario) {
  return [...new Set([test.leader, ...test.steps.flatMap(s => [
    ...s.retain, ...s.messages.flatMap(m => [m.from, m.to]),
  ])])]
}

function validate(raw: unknown): asserts raw is Scenario {
  fields(raw, ['name', 'leader', 'steps', 'deniedBy'])
  check(id(raw.name) && id(raw.leader))
  names(raw.deniedBy)
  check(Array.isArray(raw.steps) && raw.steps.length >= 1 && raw.steps.length <= 32)
  for (const step of raw.steps) {
    fields(step, ['messages', 'retain', 'finish'])
    names(step.retain)
    check(typeof step.finish === 'boolean' && Array.isArray(step.messages) && step.messages.length <= 240)
    const pairs = new Set<string>()
    for (const m of step.messages) {
      fields(m, ['from', 'to', 'count'])
      check(id(m.from) && id(m.to) && m.from !== m.to && typeof m.count === 'number' &&
        Number.isInteger(m.count) && m.count >= 1 && m.count <= 16)
      const pair = m.from + ':' + m.to
      check(!pairs.has(pair))
      pairs.add(pair)
    }
  }
  // A structural error cannot serve as an expected denial. Check the trace
  // against a permissive roster before applying the real team's constraints.
  const test = raw as unknown as Scenario
  const members = participants(test)
  check(members.length >= 2 && members.length <= 16)
  const open = { ...blank, members, leader: test.leader, edges: network(members, test.leader, true),
    budget: { ...blank.budget, max_rounds: 32, max_sessions: 128, max_messages: 512 } }
  const last = test.steps.at(-1)!
  if (!test.deniedBy.length) {
    check(rehearse(open, test.steps).finished)
    return
  }
  check(!last.finish && last.messages.length === 1 && !last.retain.length)
  const prior = rehearse(open, test.steps.slice(0, -1))
  check(!prior.errors.length && !prior.finished)
  const { from, to, count } = last.messages[0]
  const frame = prior.frames.at(-1)!
  const sender = frame.turns.find(t => t.agent === from)
  check(sender && frame.usage.messages + count <= 512)
  check(test.deniedBy.every(n => n !== to && sender.origins.includes(n)))
}

export function parseScenarios(text: string): Scenario[] {
  const data = parseTeamJson(text)
  fields(data, ['schema', 'tests'])
  check(data.schema === schema && Array.isArray(data.tests) && data.tests.length > 0 && data.tests.length <= 32)
  const tests: Scenario[] = []
  for (const value of data.tests) {
    validate(value)
    check(!tests.some(t => t.name === value.name))
    tests.push(value)
  }
  return tests
}

export function serializeScenarios(tests: Scenario[]) {
  const text = JSON.stringify({ schema, tests }) + '\n'
  check(new TextEncoder().encode(text).length <= teamFileLimit)
  return text
}

function denial(team: Draft, steps: Step[]) {
  const last = steps.at(-1)
  if (!last || last.finish || last.retain.length || last.messages.length !== 1) return []
  const prefix = rehearse(team, steps.slice(0, -1))
  if (prefix.errors.length || prefix.finished) return []
  const frame = prefix.frames.at(-1)!
  const { from, to, count } = last.messages[0]
  const sender = frame.turns.find(t => t.agent === from)
  if (!sender || !team.members.includes(to) || frame.usage.messages + count > team.budget.max_messages) return []
  return missingRoutes(new Set(team.edges), sender, to)
}

export function capture(team: Draft, steps: Step[], name: string): Scenario {
  const deniedBy = denial(team, steps)
  const test = { name, leader: team.leader, steps, deniedBy }
  validate(test)
  check(deniedBy.length || rehearse(team, steps).finished)
  return test
}

export function runScenario(team: Draft, test: Scenario) {
  if (team.council || team.dispatch) return 'Requires conversation mode.'
  if (test.leader !== team.leader) return 'The leader changed.'
  if (participants(test).some(n => !team.members.includes(n))) return 'A participant is missing.'
  if (test.deniedBy.length) {
    const actual = denial(team, test.steps)
    if (!actual.length) return 'Expected denial missing or the required round is unreachable.'
    if (actual.length !== test.deniedBy.length || actual.some(n => !test.deniedBy.includes(n))) {
      return 'Blocking permissions changed. Now missing from ' + actual.join(', ') + '.'
    }
  } else {
    const result = rehearse(team, test.steps)
    if (!result.finished) return result.errors[0] ?? 'No final answer.'
  }
  return null
}
