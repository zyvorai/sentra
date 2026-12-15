// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { compile } from "./workflow-plan.js";

async function inspect(client, plan, agent, steps, signal) {
  const cap = Object.hasOwn(plan.agentLimits, agent) ? plan.agentLimits[agent] : plan.concurrency;
  const row = {
    agent, steps: steps.map(step => step.id),
    upperBound: Math.min(plan.concurrency, cap, steps.length), errors: [], warnings: [],
  };
  let record;
  try {
    record = await client.agents.get(agent);
  } catch (error) {
    signal?.throwIfAborted();
    if (error?.status === 404) row.errors.push("not_found");
    else if ([401, 403].includes(error?.status)) row.errors.push("access_denied");
    else row.errors.push("unavailable");
    return row;
  }
  signal?.throwIfAborted();
  const manifest = record?.manifest;
  if (record?.name !== agent || typeof record.digest_sha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(record.digest_sha256) ||
      record.version !== record.digest_sha256.slice(0, 12) ||
      !manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    row.errors.push("invalid_deployment");
    return row;
  }
  row.digest = record.digest_sha256;
  if (plan.digests && plan.digests[agent] !== row.digest) row.errors.push("digest_mismatch");
  if (manifest.home_volume?.per_user === true && steps.some(step => !step.user_id)) {
    row.errors.push("user_required");
  }
  const capacity = manifest.max_concurrent_sessions;
  if (capacity != null) {
    if (!Number.isSafeInteger(capacity) || capacity <= 0) row.errors.push("invalid_capacity");
    else {
      row.capacity = capacity;
      if (capacity < row.upperBound) row.warnings.push("capacity_below_bound");
    }
  }
  return row;
}

export async function preflightWorkflow(client, source, { signal } = {}) {
  const plan = compile(source);
  const groups = new Map();
  for (const step of plan.steps) {
    if (!groups.has(step.agent)) groups.set(step.agent, []);
    groups.get(step.agent).push(step);
  }
  const entries = [...groups];
  const deployments = [];
  let next = 0;
  async function worker() {
    while (next < entries.length) {
      signal?.throwIfAborted();
      const index = next++;
      const [agent, steps] = entries[index];
      deployments[index] = await inspect(client, plan, agent, steps, signal);
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, entries.length) }, worker));

  // Propagate root step IDs across both ordering and data dependencies.
  const byAgent = new Map(deployments.map(row => [row.agent, row]));
  const byId = new Map(plan.steps.map(step => [step.id, step]));
  const causes = new Map();
  for (const layer of plan.layers) {
    for (const id of layer) {
      const step = byId.get(id);
      const errors = byAgent.get(step.agent).errors;
      const roots = new Set();
      if (errors.some(error => error !== "user_required" || !step.user_id)) roots.add(id);
      for (const dep of step.needs) {
        for (const root of causes.get(dep)) roots.add(root);
      }
      causes.set(id, roots);
    }
  }
  const blocked = plan.steps.filter(step => causes.get(step.id).size)
    .map(({ id }) => ({ step: id, causes: [...causes.get(id)] }));
  const report = { ready: !blocked.length, pinned: !!plan.digests, deployments, blocked };
  if (report.ready) report.digests = Object.fromEntries(deployments.map(row => [row.agent, row.digest]));
  return report;
}
