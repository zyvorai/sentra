// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { describe, it, expect } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router'
import { ProjectCard } from '../Projects'
import type { Project } from '../../api/agentGateway'

const project: Project = {
  id: 'p1', name: 'Support', description: 'Inbox work', owner: 'ana', agents: ['triage', 'writer'], steward: 'triage',
  budget: { max_tool_calls: 100, resets: 'daily' }, used_tool_calls: 85, remaining_tool_calls: 15,
  window_start: '', created_at: '', updated_at: '',
}
const render = (p: Project, admin: boolean) => renderToStaticMarkup(
  <MemoryRouter><ProjectCard project={p} admin={admin} onEdit={() => {}} onDelete={() => {}} /></MemoryRouter>)

describe('ProjectCard', () => {
  it('shows the owner, steward, agents and how much of the shared budget is used, with a word for the state', () => {
    const html = render(project, false)
    expect(html).toContain('Owner ana · Steward triage')
    expect(html).toContain('85 of 100 requests used')
    expect(html).toContain('Near the limit')
    expect(html).toContain('triage</a> (steward)')
    expect(html).toContain('Agents (2)')
    expect(html).toContain('aria-label="Support budget used"')
  })

  it('offers editing and deleting only to an admin, naming the project in each button', () => {
    expect(render(project, false)).not.toContain('Edit Support')
    const html = render(project, true)
    expect(html).toContain('Edit Support')
    expect(html).toContain('Delete Support')
  })

  it('handles a project with no budget and no agents', () => {
    const html = render({ ...project, budget: null, remaining_tool_calls: null, agents: [], steward: null }, false)
    expect(html).toContain('No shared budget')
    expect(html).toContain('No budget')
    expect(html).toContain('No agents yet.')
    expect(html).not.toContain('<progress')
  })
})
