// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { network, preset } from '../lib/swarmBuilder'
import { routeCoverage } from '../lib/swarmCoverage'
import { policyImpact } from '../lib/swarmImpact'
import { cutoverSteps } from '../lib/swarmRehearsal'
import { capture } from '../lib/swarmScenarios'
import { ImpactReport } from './SwarmImpact'

const mesh = preset(false)
const hub = { ...mesh, edges: network(mesh.members, mesh.leader, false) }
const steps = cutoverSteps()
const success = capture(mesh, steps, 'exchange')
const denial = capture(hub, [steps[0], { ...steps[1], messages: steps[1].messages.slice(0, 1) }], 'isolate')
const tests = [success, denial]

it('separates fixes, regressions and untested changes using passing candidate tests only', () => {
  const result = policyImpact(mesh, hub, tests)
  expect(result.summary).toMatchObject({ regressions: [1], fixes: [2], disabled: 2, enabled: 0, uncovered: 1 })
  expect(result.changes.find(c => c.covered)?.direct).toEqual([2])
  expect(policyImpact(hub, mesh, tests).summary).toMatchObject({ regressions: [2], fixes: [1], enabled: 2, uncovered: 0 })
})

it('ignores ordering and identifies stable test outcomes', () => {
  const reverse = { ...mesh, members: [...mesh.members].reverse(), edges: [...mesh.edges].reverse() }
  expect(policyImpact(mesh, reverse, tests).summary).toMatchObject({
    passing: [1], stillFailing: [2], enabled: 0, disabled: 0, uncovered: 0,
  })
})

it('distinguishes membership, leadership and budget changes from disabled permissions', () => {
  const members = [mesh.members[1], mesh.members[2], 'new']
  const next = { ...mesh, members, leader: members[0], edges: network(members, members[0], true),
    budget: { ...mesh.budget, max_sessions: 3 } }
  const result = policyImpact(mesh, next, tests)
  expect(result.summary).toMatchObject({ leaderChanged: true, retired: 4, membersAdded: 1, membersRemoved: 1,
    enabled: 4, disabled: 0, budgetsChanged: 1, regressions: [1], stillFailing: [2] })
  expect(result.added).toEqual(['new'])
  expect(result.removed).toEqual([mesh.leader])
})

it('reports upstream hits independently of direct sends', () => {
  const [lead, copy, gate] = mesh.members
  const route = (from: string, to: string) => ({ messages: [{ from, to, count: 1 }], retain: [], finish: false })
  const chain = capture(mesh, [route(lead, copy), route(copy, gate), route(gate, lead), steps[3]], 'chain')
  const old = { ...mesh, edges: mesh.edges.filter(e => e !== lead + ':' + gate) }
  expect(policyImpact(old, mesh, [chain]).changes).toEqual([
    { from: lead, to: gate, enabled: true, covered: true, direct: [], upstream: [1] },
  ])
})

it('renders reasons locally but exports counts and positions without identifiers', () => {
  const html = renderToStaticMarkup(<ImpactReport draft={hub} baseline={mesh} tests={tests}
    report={routeCoverage(hub, tests)} load={() => undefined}/>)
  expect(html).toContain('New failures (1)')
  expect(html).toContain('Rehearse exchange')
  expect(html).toContain('untested')
  const payload = decodeURIComponent(html.split('charset=utf-8,')[1].split('"')[0])
  expect(JSON.parse(payload).regressions).toEqual([1])
  expect(payload).not.toMatch(/swarm-|exchange|isolate/)
})
