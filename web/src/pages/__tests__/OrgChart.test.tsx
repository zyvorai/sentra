// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { describe, it, expect } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router'
import { Tree } from '../OrgChart'
import type { OrgAgent } from '../../api/agents'

const a = (name: string, over: Partial<OrgAgent> = {}): OrgAgent => ({ name, version: 'v', role: null, reports_to: null, owner: null, may_call: null, ...over })

describe('Tree', () => {
  it('nests reports under their lead and shows role, owner and problems in words', () => {
    const html = renderToStaticMarkup(<MemoryRouter><Tree problems={new Map([['triage', ['may call ghost, which is not deployed']]])}
      nodes={[{ agent: a('lead', { role: 'Lead', owner: 'sus' }), reports: [{ agent: a('triage'), reports: [] }] }]} /></MemoryRouter>)
    expect(html).toContain('Lead · owner sus')
    expect(html).toContain('no role set')
    expect(html).toContain('Problem: may call ghost, which is not deployed')
    expect(html.indexOf('lead')).toBeLessThan(html.indexOf('triage'))
    expect(html.match(/<ul/g)).toHaveLength(2)
  })
  it('renders nothing for an empty forest', () => {
    expect(renderToStaticMarkup(<MemoryRouter><Tree nodes={[]} problems={new Map()} /></MemoryRouter>)).toBe('')
  })
})
