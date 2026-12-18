// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import type { ControlStatus, ControlsReport } from '../api/agentGateway'

export const STATUS_LABEL: Record<ControlStatus, string> = {
  enforced: 'On',
  partial: 'Partly on',
  off: 'Off',
  not_applicable: 'Not used',
}

export const STATUS_ORDER: ControlStatus[] = ['enforced', 'partial', 'off', 'not_applicable']

export interface ControlRow {
  id: string
  title: string
  summary: string
  refs: string[]
  counts: Record<ControlStatus, number>
  /** Agents where the control is on or partly on, out of agents that use it at all. */
  covered: number
  applicable: number
}

/** One row per control with how many agents have it on, for the table. */
export function controlRows(report: ControlsReport): ControlRow[] {
  return report.controls.map(c => {
    const counts: Record<ControlStatus, number> = { enforced: 0, partial: 0, off: 0, not_applicable: 0 }
    for (const a of report.agents) {
      const s = a.controls[c.id]?.status
      if (s) counts[s] += 1
    }
    return {
      id: c.id,
      title: c.title,
      summary: c.summary,
      refs: c.maps.map(m => `${shortFramework(m.framework)} ${m.ref}`),
      counts,
      covered: counts.enforced,
      applicable: counts.enforced + counts.partial + counts.off,
    }
  })
}

/** A short tag for a framework id, as shown on a chip. */
export function shortFramework(id: string): string {
  if (id === 'owasp-agentic-2026') return 'OWASP'
  if (id === 'eu-ai-act') return 'EU AI Act'
  if (id === 'nist-ai-rmf') return 'NIST'
  return id
}

/** "3 of 5 agents" or "no agent uses it" for a row. */
export function coverageText(row: ControlRow): string {
  if (row.applicable === 0) return 'no agent uses it'
  return `${row.covered} of ${row.applicable} agent${row.applicable === 1 ? '' : 's'}`
}
