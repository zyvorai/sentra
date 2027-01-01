// Copyright 2027 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

/** Total cost divided by passed cases, in USD; null when nothing passed or no price was reported. */
export const costPerPass = (cost, passed) => (cost > 0 && passed > 0 ? cost / passed : null);

/**
 * Quality and cost of each agent version on one eval set, oldest version first: the latest complete run of the set's current
 * cases per version. A run in which a case could not run says nothing about the version, so it is left out.
 */
export function evalTrend(set, runs) {
  const usable = runs
    .filter((r) => r.eval_id === set.id && r.status === "done" && (r.revision ?? 1) === (set.revision ?? 1)
      && r.results.length === r.total && r.total > 0 && r.results.every((c) => c.error == null))
    .sort((a, b) => Date.parse(a.started_at) - Date.parse(b.started_at));
  const versions = new Map();
  for (const run of usable) {
    const cost = run.results.reduce((sum, c) => sum + c.cost, 0) / run.total;
    const seen = versions.get(run.agent_version);
    versions.set(run.agent_version, {
      agent_version: run.agent_version,
      runs: (seen?.runs ?? 0) + 1,
      last_run_at: run.started_at,
      pass_rate: run.results.filter((c) => c.passed).length / run.total,
      // A missing price shows as zero, so zero is not a cost.
      cost_per_case: cost > 0 ? cost : null,
      // Cost and quality together: what the run spent for each case that passed.
      cost_per_pass: costPerPass(cost * run.total, run.results.filter((c) => c.passed).length),
    });
  }
  return [...versions.values()];
}
