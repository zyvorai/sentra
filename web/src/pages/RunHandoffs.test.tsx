// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router'
import { expect, it } from 'vitest'
import type { SessionView } from '../api/agents'
import RunHandoffs from './RunHandoffs'

const id = '00000000-aaaa-bbbb-cccc-111111111111'
const source = { id, agent: 'first', status: 'completed', input: 'private', updated_at: '2026-12-01' } as SessionView
const child = { ...source, id: 'child', agent: 'second', status: 'running', waiting: true,
  request_id: 'handoff:' + id + ':verification:' + 'a'.repeat(32) }

function render(sessions: SessionView[], canWrite: boolean) {
  return renderToStaticMarkup(<MemoryRouter>
    <RunHandoffs sessions={sessions} canWrite={canWrite} now={Date.now()} from={id}/>
  </MemoryRouter>)
}

it('keeps viewers read-only and withholds absent source links', () => {
  const html = render([child], false)
  expect(html).toContain('Waiting for input')
  expect(html).toContain('Unavailable')
  expect(html).not.toContain(id)
  expect(html).not.toContain('Preview handoff')
  expect(html).not.toContain('private')
})

it('links visible source and recipient without prefilling the original payload', () => {
  const html = render([source, child], true)
  expect(html).toContain('Preview handoff')
  expect(html).toContain('/app/runs/' + id)
  expect(html).toContain('/app/runs/child')
  expect(html).not.toContain('private')
})
