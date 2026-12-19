// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router'
import { expect, it } from 'vitest'
import type { SessionView } from '../api/agents'
import SwarmMonitor from './SwarmMonitor'

it('shows a run link without rendering the inbox or private state', () => {
  const run = { id: 'session', agent: 'lead', user_id: 'alex', request_id: 'swarm:example:1:lead',
    start_policy: 'cold-only', status: 'completed', input: {
      protocol: 'sentra.swarm.v1', run_id: 'example', round: 1, leader: 'lead', agent: 'lead', peers: ['worker'],
      state: 'sensitive-state', messages: [{ from: null, origins: [], text: 'sensitive-task' }],
    } } as SessionView
  const html = renderToStaticMarkup(<MemoryRouter><SwarmMonitor sessions={[run]} now={Date.now()}/></MemoryRouter>)
  expect(html).toContain('/app/runs/session')
  expect(html).toContain('Reveal leader answer')
  expect(html).toContain('Reveal text')
  expect(html).not.toContain('sensitive-task')
  expect(html).not.toContain('sensitive-state')
})
