// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import type { SkillGate, SkillRecord } from '../api/agents'

/** Skills whose name, description or scope contains the search text. */
export function searchSkills(skills: SkillRecord[], query: string): SkillRecord[] {
  const q = query.trim().toLowerCase()
  if (!q) return skills
  return skills.filter(s => [s.name, s.description, s.scope].some(v => v?.toLowerCase().includes(q)))
}

export const GATE_LABEL: Record<SkillGate['state'], string> = {
  evaluating: 'Being scored',
  released: 'Passed',
  held: 'Held back',
  superseded: 'Replaced before it was scored',
}

/** One line per golden set that looked at a version: how the agent did before and with it. */
export function scoreLines(gate: SkillGate): string[] {
  return gate.agents.flatMap(a =>
    a.evals.map(
      v =>
        `${a.agent} · ${v.eval}: ${Math.round(v.baseline.quality)}% before, ${Math.round(v.candidate.quality)}% with this version`,
    ),
  )
}
