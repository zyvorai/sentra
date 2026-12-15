// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

const hash = /^[0-9a-f]{64}$/;
const validCount = value => Number.isSafeInteger(value) && value >= 0;
const object = value => value && typeof value === "object" && !Array.isArray(value);

export function validateReadiness(config) {
  const policy = config.readiness;
  if (policy === undefined) return;
  if (!object(policy) || Object.keys(policy).some(key => !["startPolicy", "requireModel", "digests", "verifiedStart"].includes(key)) ||
      (policy.startPolicy !== undefined && !["prefer-warm", "require-warm", "cold-only"].includes(policy.startPolicy)) ||
      (policy.verifiedStart !== undefined && typeof policy.verifiedStart !== "boolean") ||
      (policy.requireModel !== undefined && typeof policy.requireModel !== "boolean")) {
    throw new TypeError("invalid mission readiness policy");
  }
  const names = [config.reviewer, ...config.workers.map(worker => worker.agent)];
  if (config.planner) names.push(config.planner);
  if (policy.digests !== undefined && (!object(policy.digests) || Object.keys(policy.digests).length !== names.length ||
      !names.every(name => Object.hasOwn(policy.digests, name) && typeof policy.digests[name] === "string" &&
        hash.test(policy.digests[name])))) throw new TypeError("expected one SHA-256 digest per configured deployment");
}

// Upper bounds for concurrent sessions. Review holds the originating worker
// slot. A fixed plan may route no work at all to a configured deployment.
function targets(config, plan) {
  const result = [];
  if (config.planner) result.push({ role: "planner", agent: config.planner, demand: 1 });
  let slots = 0;
  for (const worker of config.workers) {
    const count = plan ? plan.tasks.filter(task => task.agent === worker.agent).length : config.maxTasks;
    const demand = Math.min(config.concurrency, worker.slots, count);
    if (demand) result.push({ role: "worker", agent: worker.agent, demand });
    slots += demand;
  }
  result.push({ role: "reviewer", agent: config.reviewer, demand: Math.min(slots, config.concurrency, config.maxTasks) });
  return result;
}

function identity(record, agent) {
  return record?.name === agent && typeof record.digest_sha256 === "string" && hash.test(record.digest_sha256) &&
    record.version === record.digest_sha256.slice(0, 12);
}

function issue(error) {
  if (error?.status === 404) return "not_found";
  if (error?.status === 401 || error?.status === 403) return "access_denied";
  return "unavailable";
}

async function inspect(client, config, target, startPolicy, signal) {
  const { agent, demand } = target;
  const errors = [], warnings = [];
  const row = { ...target, errors, warnings };
  let record;
  try {
    record = await client.agents.get(agent);
  } catch (error) {
    signal?.throwIfAborted();
    errors.push(issue(error));
    return row;
  }
  signal?.throwIfAborted();
  if (!identity(record, agent) || !object(record.manifest)) {
    errors.push("invalid_deployment");
    return row;
  }
  const manifest = record.manifest;
  row.digest = record.digest_sha256;
  row.version = record.version;
  row.modelConfigured = object(manifest.model_socket) &&
    typeof manifest.model_socket.base_url === "string" && !!manifest.model_socket.base_url.trim();
  row.requiresUser = manifest.home_volume?.per_user === true;
  if (config.readiness?.digests && config.readiness.digests[agent] !== row.digest) errors.push("digest_mismatch");
  if (config.readiness?.requireModel && !row.modelConfigured) errors.push("model_missing");
  if (row.requiresUser && !config.user_id) errors.push("user_required");
  const cap = manifest.max_concurrent_sessions;
  if (cap != null) {
    if (!validCount(cap) || !cap) errors.push("invalid_capacity");
    else {
      row.capacity = cap;
      if (cap < demand) warnings.push("capacity_below_demand");
    }
  }
  if (startPolicy === "cold-only") return row;
  const poolIssues = startPolicy === "require-warm" ? errors : warnings;
  let pool;
  try {
    pool = await client.agents.warmPool(agent);
  } catch (error) {
    signal?.throwIfAborted();
    poolIssues.push("pool_" + issue(error));
    return row;
  }
  signal?.throwIfAborted();
  if (pool?.agent !== agent || pool.agent_version !== row.version ||
      ![pool.ready, pool.desired, pool.reconciling, pool.claiming].every(validCount)) {
    errors.push("invalid_pool");
    return row;
  }
  row.pool = { ready: pool.ready, desired: pool.desired, reconciling: pool.reconciling, claiming: pool.claiming };
  if (!pool.ready || !pool.desired) poolIssues.push("no_warm_capacity");
  else if (pool.ready < demand) warnings.push("warm_below_demand");
  return row;
}

export async function inspectDeployments(client, config, plan, signal) {
  const startPolicy = config.readiness?.startPolicy ?? "prefer-warm";
  const deployments = [];
  if (config.user_id !== undefined && (!/^[a-z0-9][a-z0-9._-]{0,31}$/.test(config.user_id) ||
      config.user_id.includes(".."))) throw new TypeError("invalid runtime user ID");
  for (const target of targets(config, plan)) {
    signal?.throwIfAborted();
    deployments.push(await inspect(client, config, target, startPolicy, signal));
  }
  return {
    verifiedStart: config.readiness?.verifiedStart === true,
    ready: deployments.every(row => !row.errors.length), startPolicy, deployments,
    maximumSessions: plan?.maximum ?? config.maxSessions,
    planning: config.planner ? "dynamic" : "fixed",
  };
}

export class MissionReadinessError extends Error {
  constructor(report) {
    super("mission deployment checks failed");
    this.name = "MissionReadinessError";
    this.report = report;
  }
}

export async function verifyDeployment(client, agent, expected, signal) {
  let current;
  try {
    current = await client.agents.get(agent);
  } catch (error) {
    signal.throwIfAborted();
    throw new Error("mission deployment recheck failed: " + issue(error));
  }
  signal.throwIfAborted();
  if (!identity(current, agent) || current.digest_sha256 !== expected) {
    throw new Error("mission deployment changed before dispatch");
  }
}
