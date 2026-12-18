// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { describe, expect, it } from 'vitest'
import type { ControlsReport } from '../api/agentGateway'
import { controlRows, coverageText, shortFramework } from './controlsMap'

const report: ControlsReport = {
  format: 'sentra.controls/1',
  disclaimer: 'x',
  frameworks: [],
  controls: [
    { id: 'taint', title: 'Taint', summary: 's', maps: [{ framework: 'owasp-agentic-2026', ref: 'ASI01', title: 'Agent Goal Hijack' }] },
    { id: 'credential-broker', title: 'Broker', summary: 's', maps: [{ framework: 'eu-ai-act', ref: 'Art. 15', title: null }] },
  ],
  runtime: [],
  agents: [
    { name: 'a', version: 'v1', owner: null, tally: {}, controls: { taint: { status: 'enforced', detail: '' }, 'credential-broker': { status: 'not_applicable', detail: '' } } },
    { name: 'b', version: 'v1', owner: 'x', tally: {}, controls: { taint: { status: 'off', detail: '' }, 'credential-broker': { status: 'not_applicable', detail: '' } } },
  ],
}

describe('controlsMap', () => {
  it('counts statuses per control and tags the framework', () => {
    const rows = controlRows(report)
    expect(rows[0].counts).toEqual({ enforced: 1, partial: 0, off: 1, not_applicable: 0 })
    expect(rows[0].refs).toEqual(['OWASP ASI01'])
    expect(rows[1].refs).toEqual(['EU AI Act Art. 15'])
  })
  it('does not count agents that do not use a control as missing it', () => {
    const rows = controlRows(report)
    expect(coverageText(rows[0])).toBe('1 of 2 agents')
    expect(coverageText(rows[1])).toBe('no agent uses it')
  })
  it('keeps an unknown framework id readable', () => {
    expect(shortFramework('iso-x')).toBe('iso-x')
  })
})
