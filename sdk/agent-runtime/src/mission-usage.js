// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { add, collectAuditUsage, counters } from "./audit-usage.js";
import { digest } from "./workflow-plan.js";

// Runtime JSON can reorder keys. Keep the existing resume hash intact and
// store a separate, order-independent digest for read-only attribution.
export function inputDigest(input) {
  return digest(JSON.stringify(input, (_, value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
  }));
}

function entries(state, config) {
  const seen = new Set();
  const workers = new Map(config.workers.map(w => [w.agent, w.capabilities]));
  return state.jobs.map(job => {
    if (!/^(?:planner::0|(?:worker|reviewer):[a-zA-Z0-9_-]{1,64}:[0-3](?::[1-3])?)$/.test(job.id)) {
      throw new Error("invalid mission usage job");
    }
    const [role, taskId, round, retry = "0"] = job.id.split(":");
    const { sessionId, agent } = job;
    const capabilities = workers.get(agent);
    if (typeof agent !== "string" || (role === "worker" ? !capabilities : config[role] !== agent) ||
        Number(round) > config.maxRevisions || Number(retry) > (config.maxRetries ?? 0) ||
        (sessionId && seen.has(sessionId))) throw new Error("invalid mission usage assignment");
    if (sessionId) seen.add(sessionId);
    return {
      role, agent, taskId: taskId || null, sessionId, capabilities, job,
      requestId: "mission:" + state.runId + ":" + job.id,
      round: Number(round) + 1, attempt: Number(retry) + 1,
    };
  });
}

function verify(session, entry, config, row) {
  const { job, sessionId, requestId, agent, taskId, capabilities } = entry;
  if (job.inputDigest === undefined && digest([agent, session.input]) !== job.hash) {
    row.issues.push("legacy_input_unverified");
  }
  if (session.id !== sessionId || session.agent !== agent || session.request_id !== requestId ||
      session.parent_session_id != null || session.input?.objective !== config.objective ||
      (config.user_id !== undefined && config.user_id !== session.user_id) ||
      (taskId && session.input.taskId !== taskId) ||
      (capabilities && !capabilities.includes(session.input.capability)) ||
      (job.inputDigest !== undefined && job.inputDigest !== inputDigest(session.input)) ||
      (!["starting", "running"].includes(job.status) && job.status !== session.status)) {
    throw new Error("mission usage session identity mismatch");
  }
}

function group(sessions, key) {
  const groups = new Map();
  for (const row of sessions) {
    const id = row[key];
    if (!groups.has(id)) groups.set(id, { [key]: id, sessions: 0, partial: false, usage: counters() });
    const item = groups.get(id);
    item.sessions++;
    item.partial ||= row.issues.length > 0;
    add(item.usage, row.usage);
  }
  return [...groups.values()];
}

export async function collectMissionUsage(client, state, config, settings) {
  const jobs = entries(state, config);
  const { sessions, replacements, ...base } = await collectAuditUsage(client, state.runId, jobs,
    (session, entry, row) => verify(session, entry, config, row), settings);
  const settled = ["completed", "needs_review", "declined"].includes(state.monitor?.phase);
  if (!settled) {
    base.partial = true;
    if (base.budget) {
      if (base.budget.state === "below") base.budget.state = "unknown";
      base.budget.remaining = null;
    }
  }
  const initial = counters(), revisions = counters();
  const rows = sessions.map(({ role, attempt, sessionId, status, usage, issues }, i) => {
    const { agent, taskId, round } = jobs[i];
    // Mutually exclusive categories. A retry within a revision counts once.
    const category = attempt > 1 ? "retry" : round > 1 ? "revision" : "initial";
    if (category === "initial") add(initial, usage);
    if (category === "revision") add(revisions, usage);
    return { role, agent, taskId, round, attempt, category, sessionId, status, usage, issues };
  });
  return {
    ...base, settled, initial, revisions, retries: replacements, sessions: rows,
    tasks: group(rows.filter(row => row.taskId !== null), "taskId"),
    deployments: group(rows, "agent"),
  };
}
