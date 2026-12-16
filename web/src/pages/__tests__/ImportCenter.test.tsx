// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { describe, it, expect } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { LibraryReview, TemplateReview } from '../ImportCenter'
import type { LibraryPreview, TemplatePreview } from '../../api/agents'

const sha = 'b'.repeat(40)
const tpl = (grants: Partial<TemplatePreview['grants']> = {}): TemplatePreview => ({
  repo: 'acme/t', commit: sha, path: 'agents/x', name: 'x', digest: 'dg', manifest: {} as never, bundle_bytes: 2048, files: ['agent.py', 'SKILL.md'],
  grants: { runtime: 'python3', credentials: [], egress_allow_hosts: [], identity_hosts: [], may_call: [], ...grants },
})
const lib = (statuses: ('new' | 'unchanged' | 'conflict')[]): LibraryPreview => ({
  repo: 'acme/s', commit: sha, path: '', prefix: '', scope: null, digest: 'dg', conflicts: statuses.filter(s => s === 'conflict').length,
  skills: statuses.map((status, i) => ({ name: 's' + i, version: 'v', status, description: null, files: 1, executable: [] })),
})

describe('TemplateReview', () => {
  it('lists what the agent is given and the files, and stays calm for a template that asks for nothing', () => {
    const html = renderToStaticMarkup(<TemplateReview t={tpl()} />)
    expect(html).toContain('Uses no credentials.')
    expect(html).toContain('Cannot reach any outside host.')
    expect(html).toContain('Files (2)')
    expect(html).not.toContain('asks for outside access')
  })
  it('warns when it asks for credentials, hosts or private networks', () => {
    const html = renderToStaticMarkup(<TemplateReview t={tpl({ credentials: ['TOKEN'], egress_allow_hosts: ['api.x.io'] })} />)
    expect(html).toContain('asks for outside access')
    expect(html).toContain('TOKEN')
    expect(html).toContain('api.x.io')
  })
})

describe('LibraryReview', () => {
  it('says a conflict refuses the whole import and how to avoid it', () => {
    const html = renderToStaticMarkup(<LibraryReview l={lib(['new', 'conflict'])} />)
    expect(html).toContain('1 new, 0 unchanged, 1 in conflict')
    expect(html).toContain('whole import is refused')
    expect(html).toContain('prefix')
  })
  it('shows no refusal for a clean library', () => {
    expect(renderToStaticMarkup(<LibraryReview l={lib(['new', 'unchanged'])} />)).not.toContain('refused')
  })
})
