// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import type { EvalRun, EvalSet } from '../api/agentGateway'

export interface VersionTrend {
  agentVersion: string
  runs: number
  /** 0 to 1. */
  passRate: number
  /** USD; null when no price was reported (a missing price shows as zero). */
  costPerCase: number | null
  /** Cost and quality together: USD spent for each case that passed; null when nothing passed or no price was reported. */
  costPerPass: number | null
}

/** Total cost divided by passed cases. The same rule as the runtime's gate. */
export const costPerPass = (cost: number, passed: number): number | null => (cost > 0 && passed > 0 ? cost / passed : null)

/**
 * Quality and cost of each agent version, oldest first: the latest complete run of the set's current cases per version.
 * A run in which a case could not run says nothing about the version. The same rule as the SDK's `evalTrend`.
 */
export function evalTrend(set: EvalSet, runs: EvalRun[]): VersionTrend[] {
  const usable = runs
    .filter((r) => r.eval_id === set.id && r.status === 'done' && (r.revision ?? 1) === (set.revision ?? 1)
      && r.results.length === r.total && r.total > 0 && r.results.every((c) => !c.error))
    .sort((a, b) => Date.parse(a.started_at) - Date.parse(b.started_at))
  const versions = new Map<string, VersionTrend>()
  for (const run of usable) {
    const cost = run.results.reduce((sum, c) => sum + c.cost, 0) / run.total
    versions.set(run.agent_version, {
      agentVersion: run.agent_version,
      runs: (versions.get(run.agent_version)?.runs ?? 0) + 1,
      passRate: run.results.filter((c) => c.passed).length / run.total,
      costPerCase: cost > 0 ? cost : null,
      costPerPass: costPerPass(cost * run.total, run.results.filter((c) => c.passed).length),
    })
  }
  return [...versions.values()]
}
