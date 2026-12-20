// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { limits, type Budget, type Draft } from './swarmBuilder.ts'
import { routeCoverage } from './swarmCoverage.ts'
import type { Scenario } from './swarmScenarios.ts'

type Coverage = ReturnType<typeof routeCoverage>
const difference = (left: string[], right: string[]) => left.filter(n => !right.includes(n)).sort()

// Use one suite on both sides. Only passing candidate cases count toward
// changed permissions. A retired endpoint is outside the candidate matrix.
export function policyImpact(before: Draft, after: Draft, tests: Scenario[], current: Coverage = routeCoverage(after, tests)) {
  const prior = routeCoverage(before, tests)
  const added = difference(after.members, before.members)
  const removed = difference(before.members, after.members)
  const budgets = (Object.keys(limits) as (keyof Budget)[])
    .filter(key => before.budget[key] !== after.budget[key])
    .map(key => ({ label: limits[key][0], before: before.budget[key], after: after.budget[key] }))
  const outcomes = { regressions: [] as number[], fixes: [] as number[], stillFailing: [] as number[], passing: [] as number[] }
  tests.forEach((_, i) => {
    const group = prior.failures[i]
      ? current.failures[i] ? outcomes.stillFailing : outcomes.fixes
      : current.failures[i] ? outcomes.regressions : outcomes.passing
    group.push(i + 1)
  })
  const old = new Set(before.edges)
  const changes = current.routes.filter(r => old.has(r.from + ':' + r.to) !== r.enabled)
    .map(r => ({
      from: r.from, to: r.to, enabled: r.enabled,
      direct: [...r.direct], upstream: [...r.upstream],
      covered: !!(r.direct.size || r.upstream.size),
    }))
  const retired = before.edges.filter(edge => edge.split(':').some(n => removed.includes(n))).sort()
  const uncovered = changes.filter(c => !c.covered)
  // Keep names, pins, raw failure reasons and absolute budget values out of CI.
  const summary = {
    ...outcomes, leaderChanged: before.leader !== after.leader,
    membersAdded: added.length, membersRemoved: removed.length, budgetsChanged: budgets.length,
    enabled: changes.filter(c => c.enabled).length, disabled: changes.filter(c => !c.enabled).length,
    retired: retired.length, uncovered: uncovered.length,
    baselineCoverage: prior.counts.all, candidateCoverage: current.counts.all,
  }
  return { summary, added, removed, budgets, changes, retired, previousFailures: prior.failures }
}
