// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { describe, it, expect } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router'
import EphemeralPanel from '../EphemeralPanel'
import type { SessionView } from '../../api/agents'

describe('EphemeralPanel', () => {
  it('starts closed, explains what a child agent is, and offers the setup only once the agent is read', () => {
    const html = renderToStaticMarkup(<MemoryRouter><EphemeralPanel session={{ id: 's', agent: 'triage' } as SessionView} /></MemoryRouter>)
    expect(html).toContain('Spawn a throwaway agent')
    expect(html).toContain('narrower than its parent')
    expect(html).toContain('come out of this run')
    expect(html).toContain('disabled')
    expect(html).not.toContain('Start child agent')
  })
})
