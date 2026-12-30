// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router'
import { expect, it } from 'vitest'
import type { DataPolicyView } from '../api/agentGateway'
import { DataSensitivityCard } from './DataSensitivity'

const card = (view: DataPolicyView) =>
  renderToStaticMarkup(<MemoryRouter><DataSensitivityCard view={view} /></MemoryRouter>)

it('shows the rules and the decisions', () => {
  const html = card({
    configured: true, error: null, rules: [],
    content: [{ id: 'mark', label: 'confidential', markers: ['nightjar'], deny: ['egress'], allow_agents: [] }],
    decisions: [{ seq: 1, at: '2026-01-01T00:00:00Z', phase: 'denied', session_id: 's1',
      detail: { access: 'egress', agent: 'desk', rules: ['mark'] } }],
  })
  expect(html).toContain('mark · confidential')
  expect(html).toContain('Refused · egress · desk')
  expect(html).toContain('/app/runs/s1')
})

it('says when no policy is configured or usable', () => {
  const empty = { rules: [], content: [], decisions: [] }
  expect(card({ configured: false, error: null, ...empty })).toContain('No data policy is configured')
  expect(card({ configured: true, error: 'not valid', ...empty })).toContain('cannot be used')
})
