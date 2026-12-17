// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { describe, it, expect } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router'
import RunTicker from './RunTicker'
import type { SessionView } from '../../api/agents'

const run = (id: string, agent: string, over: Partial<SessionView> = {}): SessionView =>
  ({ id, agent, status: 'running', created_at: new Date(Date.now() - 3600_000).toISOString(), ...over }) as SessionView

const html = (active: SessionView[]) =>
  renderToStaticMarkup(<MemoryRouter><RunTicker pulse={{ active, pending: [] }} /></MemoryRouter>)

describe('RunTicker', () => {
  it('marks a run paused for a person as waiting and stops it pulsing', () => {
    const out = html([run('a', 'invoice-check', { waiting: true })])
    expect(out).toContain('run-chip-paused')
    expect(out).toContain('run-dot-paused')
    expect(out).toContain('waiting 1h')
    expect(out).not.toContain('run-pulse')
  })
  it('keeps a working run pulsing', () => {
    const out = html([run('b', 'pdf-brief')])
    expect(out).toContain('run-pulse')
    expect(out).not.toContain('run-chip-paused')
    expect(out).not.toContain('waiting')
  })
})
