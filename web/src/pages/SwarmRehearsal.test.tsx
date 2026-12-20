// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { preset } from '../lib/swarmBuilder'
import SwarmRehearsal from './SwarmRehearsal'

it('labels offline plans and identifies disabled routes without asking for payloads', () => {
  const draft = { ...preset(false), edges: [] }
  const html = renderToStaticMarkup(<SwarmRehearsal draft={draft} ready={false} suite={{ tests: [], update: () => {} }}/>)
  expect(html).toContain('Draft only')
  expect(html).toContain('Missing permission from swarm-lead')
  expect(html).toContain('Try cutover exchange')
  expect(html).toContain('Plan round 1 of 4')
  expect(html).not.toContain('textarea')
})

it('reports a regression and exports a suite separately from rehearsal counts', () => {
  const draft = preset(false)
  const test = { name: 'cutover', leader: draft.leader, deniedBy: [], steps: [
    { messages: [{ from: draft.leader, to: 'swarm-copy', count: 1 }], retain: [], finish: false },
    { messages: [{ from: 'swarm-copy', to: draft.leader, count: 1 }], retain: [], finish: false },
    { messages: [], retain: [], finish: true },
  ] }
  const html = renderToStaticMarkup(<SwarmRehearsal draft={{ ...draft, edges: [] }} ready={false}
    suite={{ tests: [test], update: () => {} }}/>)
  expect(html).toContain('cutover · Failed')
  expect(html).toContain('route-tests.json')
  expect(html).toContain('rehearsal-counts.json')
})

it('shows coverage denominators for both permission states', () => {
  const draft = preset(false)
  const html = renderToStaticMarkup(<SwarmRehearsal draft={draft} ready suite={{ tests: [], update: () => {} }}/>)
  expect(html).toContain('0 / 6 · 0%')
  expect(html).toContain('No routes')
  expect(html).toContain('Explore route coverage')
})
