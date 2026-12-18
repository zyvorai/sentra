// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router'
import { expect, it } from 'vitest'
import type { SessionView } from '../api/agents'
import RunIncidents from './RunIncidents'

it('renders a drill-down without leaking the diagnostic payload or auto-fetching reports', () => {
  const run = { agent: 'alpha', agent_version: 'v1', status: 'failed', id: 'example',
    updated_at: '2026-01-01T00:00:00Z', error: 'ENOSPC private-value' } as SessionView
  const html = renderToStaticMarkup(<MemoryRouter>
    <RunIncidents sessions={[run]} now={Date.parse(run.updated_at)} agents={['alpha']}/>
  </MemoryRouter>)
  expect(html).toContain('Storage')
  expect(html).toContain('/app/runs/example')
  expect(html).toContain('Inspect latest 1 host reports')
  expect(html).not.toContain('private-value')
})

it('does not imply zero failures from an empty denominator', () => {
  const html = renderToStaticMarkup(<MemoryRouter>
    <RunIncidents sessions={[]} now={Date.now()} agents={[]}/>
  </MemoryRouter>)
  expect(html).toContain('No outcomes')
  expect(html).not.toContain('0% failed')
})
