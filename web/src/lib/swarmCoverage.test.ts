// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { expect, it } from 'vitest'
import { blank, network, preset, type Draft } from './swarmBuilder'
import { cutoverSteps, emptyStep, type Step } from './swarmRehearsal'
import { capture, runScenario, type Scenario } from './swarmScenarios'
import { routeCoverage, suggestRoute } from './swarmCoverage'

const members = ['a', 'b', 'c', 'd']
const full = { ...blank, members, leader: 'a', edges: network(members, 'a', true) }
const hub = { ...full, edges: network(members, 'a', false) }

function send(...pairs: string[]): Step {
  return { ...emptyStep, messages: pairs.map(pair => ({ from: pair[0], to: pair[1], count: 1 })) }
}

function flip(draft: Draft, key: string) {
  return { ...draft, edges: draft.edges.includes(key) ? draft.edges.filter(e => e !== key) : [...draft.edges, key] }
}

function checkFlips(team: Draft, tests: Scenario[]) {
  const report = routeCoverage(team, tests)
  for (const row of report.routes) {
    const modified = flip(team, row.from + ':' + row.to)
    const failures = tests.flatMap((test, i) =>
      !runScenario(team, test) && runScenario(modified, test) ? [i + 1] : [])
    expect(new Set([...row.direct, ...row.upstream])).toEqual(new Set(failures))
  }
  return report
}

it('counts each directed permission once even when several tests use it', () => {
  const team = preset(false)
  const tests = ['first', 'second'].map(name => capture(team, cutoverSteps(), name))
  const { counts } = checkFlips(team, tests)
  expect(counts.all).toEqual({ total: 6, covered: 6, missing: 0, percent: 100 })
  expect(counts.disabled.percent).toBeNull()
  expect(counts.passing).toBe(2)
  expect(JSON.stringify(counts)).not.toContain('swarm-lead')
  expect(JSON.stringify(counts)).not.toContain('first')
})

it('attributes saved origins that remain relevant after idle rounds', () => {
  const test = capture(full, [send('ab', 'ad'), send('bc', 'da'), { ...send('ad'), retain: ['c'] },
    send('da'), send('ac'), send('cd'), send('da'), { ...emptyStep, finish: true }], 'idle')
  const report = checkFlips(full, [test])
  const row = report.routes.find(r => r.from === 'b' && r.to === 'd')!
  expect(row.direct.size).toBe(0)
  expect([...row.upstream]).toEqual([1])
  expect(report.counts.upstreamOnly).toBeGreaterThan(0)
})

it('covers both allowed and denied origin checks in a negative assertion', () => {
  const team = flip(full, 'b:d')
  const test = capture(team, [send('ab'), send('bc'), send('cd')], 'indirect')
  const report = checkFlips(team, [test])
  expect(report.counts.disabled).toEqual({ total: 1, covered: 1, percent: 100, missing: 0 })
  expect(report.routes.find(r => r.from === 'c' && r.to === 'd')?.direct.has(1)).toBe(true)
  expect(report.routes.find(r => r.from === 'b' && r.to === 'd')?.upstream.has(1)).toBe(true)
})

it('gives no coverage credit to failing scenarios or empty suites', () => {
  const test = capture(hub, [send('ab'), send('bc')], 'deny')
  expect(checkFlips(full, [test]).counts).toMatchObject({ failing: 1, all: { covered: 0, percent: 0 } })
  expect(routeCoverage(hub, []).counts.all.missing).toBe(12)
})

it('suggests examples that actually detect every individual change across peer policies', () => {
  const peers = full.edges.filter(e => !hub.edges.includes(e))
  for (let mask = 0; mask < 64; mask++) {
    const team = { ...hub, edges: [...hub.edges, ...peers.filter((_, i) => mask & (1 << i))] }
    const tests = full.edges.map((key, i) => {
      const [from, to] = key.split(':')
      const test = suggestRoute(team, from, to)!
      expect(test).not.toBeNull()
      expect(runScenario(team, test)).toBeNull()
      expect(runScenario(flip(team, key), test)).not.toBeNull()
      return { ...test, name: 'example-' + i }
    })
    expect(checkFlips(team, tests).counts.all.percent).toBe(100)
  }
})

it('does not offer an impossible short exchange or an unrelated denial', () => {
  const tight = { ...full, budget: { ...full.budget, max_rounds: 3 } }
  expect(suggestRoute(tight, 'b', 'c')).toBeNull()
  expect(suggestRoute(full, 'a', 'a')).toBeNull()
  expect(suggestRoute(full, 'b', 'missing')).toBeNull()
  expect(suggestRoute(flip(hub, 'a:b'), 'b', 'c')).toBeNull()
})
