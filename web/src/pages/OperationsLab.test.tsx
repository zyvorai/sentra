// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router'
import { expect, it, vi } from 'vitest'
import { apiFetch } from '../api/client'
import { admit } from '../api/operationsLab'
import OperationsLab from './OperationsLab'

vi.mock('../api/client', async importOriginal => ({
  ...await importOriginal<typeof import('../api/client')>(), apiFetch: vi.fn(),
}))

const ticket = { expected_digest_sha256: 'a'.repeat(64), request: {
  agent: 'sre', request_id: 'lab:group:0', input: {}, start_policy: 'cold-only' as const,
} }

it('renders an idle console with no launch confirmation', () => {
  const html = renderToStaticMarkup(<MemoryRouter><OperationsLab /></MemoryRouter>)
  expect(html).toContain('Agent Arena')
  expect(html).toContain('Capacity planner')
  expect(html).not.toContain('Start verified sessions')
  expect(apiFetch).not.toHaveBeenCalled()
})

it('never falls back on deployment drift and retries with the same pinned request', async () => {
  const fetch = vi.mocked(apiFetch)
  const run = { ...ticket.request, id: 'session', agent_version: 'a'.repeat(12) }
  fetch.mockResolvedValueOnce(new Response(null, { status: 412 }))
    .mockResolvedValueOnce(Response.json({ ...run, request_id: 'other' }))
    .mockResolvedValueOnce(Response.json(run))
  expect((await admit(ticket)).error).toMatch(/changed/)
  expect((await admit(ticket)).error).toMatch(/Unconfirmed/)
  expect((await admit(ticket)).run).toEqual(run)
  expect(fetch).toHaveBeenCalledTimes(3)
  for (const [url, options] of fetch.mock.calls) {
    expect(url).toBe('/api/sessions/verified')
    expect(options).toMatchObject({ method: 'POST', redirect: 'error', body: JSON.stringify(ticket) })
  }
})
