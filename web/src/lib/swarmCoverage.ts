// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import type { Draft } from './swarmBuilder'
import { rehearse, type Step } from './swarmRehearsal.ts'
import { capture, runScenario, type Scenario } from './swarmScenarios.ts'

type Route = {
  from: string
  to: string
  enabled: boolean
  direct: Set<number>
  upstream: Set<number>
}

function summarize(routes: Route[]) {
  const covered = routes.filter(r => r.direct.size || r.upstream.size).length
  return { total: routes.length, covered, missing: routes.length - covered,
    percent: routes.length ? Math.floor(100 * covered / routes.length) : null }
}

export function routeCoverage(team: Draft, tests: Scenario[]) {
  const edges = new Set(team.edges)
  const index = new Map<string, Route>()
  const names = [...team.members].sort()
  for (const from of names) {
    for (const to of names) {
      if (from === to) continue
      const key = from + ':' + to
      index.set(key, { from, to, enabled: edges.has(key), direct: new Set(), upstream: new Set() })
    }
  }

  const failures = tests.map(test => runScenario(team, test))
  tests.forEach((test, i) => {
    if (failures[i]) return
    // Every origin except the recipient must allow the delivery. A passing
    // denial also asserts the *exact* missing set, so flipping any of these
    // permissions changes its result, including previously allowed origins.
    const { frames } = rehearse(team, test.steps)
    test.steps.forEach((step, round) => {
      const turns = new Map(frames[round].turns.map(t => [t.agent, t]))
      for (const { from, to } of step.messages) {
        for (const origin of turns.get(from)!.origins) {
          if (origin === to) continue
          const route = index.get(origin + ':' + to)!
          const hits = origin === from ? route.direct : route.upstream
          hits.add(i + 1)
        }
      }
    })
  })
  const routes = [...index.values()]
  const counts = {
    all: summarize(routes),
    enabled: summarize(routes.filter(r => r.enabled)),
    disabled: summarize(routes.filter(r => !r.enabled)),
    upstreamOnly: routes.filter(r => !r.direct.size && r.upstream.size).length,
    passing: failures.filter(f => !f).length,
    failing: failures.filter(Boolean).length,
  }
  return { counts, routes, failures }
}

function send(from: string, to: string): Step {
  return { messages: [{ from, to, count: 1 }], retain: [], finish: false }
}

// Offer a short, replayable example. Never modify the draft or save an
// expectation on behalf of the operator.
export function suggestRoute(team: Draft, from: string, to: string): Scenario | null {
  const leader = team.leader
  if (from === to || !team.members.includes(from) || !team.members.includes(to)) return null
  const enabled = team.edges.includes(from + ':' + to)
  const steps: Step[] = []
  if (from !== leader) steps.push(send(leader, from))
  steps.push(send(from, to))
  if (enabled) {
    if (to !== leader) steps.push(send(to, leader))
    steps.push({ messages: [], retain: [], finish: true })
  }
  try {
    const example = capture(team, steps, 'suggestion')
    if (enabled ? example.deniedBy.length > 0 : !example.deniedBy.includes(from)) return null
    return example
  } catch {
    return null
  }
}
