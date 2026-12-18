// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { add, collectAuditUsage, counters } from "./audit-usage.js";
import { inputDigest } from "./mission-usage.js";
import { inspectHistory } from "./workflow-history.js";

export function verifyWorkflowSession(session, entry) {
  const { step, runId, sessionId, agent, expected, pin, status } = entry;
  if (session.id !== sessionId || session.agent !== agent ||
      session.request_id !== "workflow:" + runId + ":" + step ||
      session.parent_session_id != null || session.shadow ||
      (pin && session.agent_version !== pin.slice(0, 12)) ||
      (expected.user !== undefined && session.user_id !== expected.user) ||
      (session.start_policy ?? "prefer-warm") !== expected.start ||
      !Object.hasOwn(session, "input") || inputDigest(session.input) !== expected.input ||
      (status !== "running" && session.status !== status)) {
    throw new Error("workflow usage session identity mismatch");
  }
}

function group(rows, key) {
  const groups = new Map();
  for (const row of rows) {
    const id = row[key];
    if (!groups.has(id)) groups.set(id, { [key]: id, sessions: 0, partial: false, usage: counters() });
    const item = groups.get(id);
    item.sessions++;
    item.partial ||= row.issues.length > 0;
    add(item.usage, row.usage);
  }
  return [...groups.values()];
}

export async function collectWorkflowUsage(client, plan, paths, load, requestFor, options) {
  const inputs = new Map(), entries = [];
  function snapshot(path) {
    const state = load(path);
    const jobs = new Map(state.jobs.map(job => [job.id, job]));
    const expected = new Map();
    inputs.set(state.runId, expected);
    for (const step of plan.steps) {
      const job = jobs.get(step.id);
      if (!job.sessionId) continue;
      if (step.needs.some(id => jobs.get(id).status !== "completed")) {
        throw new Error("inconsistent workflow dependencies");
      }
      const request = requestFor(step, jobs, state.runId);
      expected.set(step.id, { input: inputDigest(request.input ?? null),
        user: step.user_id, start: step.start_policy ?? "prefer-warm" });
    }
    return state;
  }
  const history = inspectHistory(paths, {}, snapshot, (runId, job, retry) => {
    const { id, agent, sessionId, status } = job;
    entries.push({ runId, step: id, agent, sessionId, status, retry,
      expected: inputs.get(runId).get(id), pin: plan.digests?.[agent],
      role: agent, attempt: retry ? 2 : 1 });
  });
  const audit = await collectAuditUsage(client, history.rootRunId, entries, verifyWorkflowSession, options);
  const sessions = audit.sessions.map(({ usage, issues, status }, index) => {
    const { runId, step, agent, retry } = entries[index];
    return { runId, step, agent, retry, status, usage, issues };
  });
  const settled = history.runs.every(run => !run.pending);
  const report = {
    rootRunId: history.rootRunId, settled, partial: audit.partial,
    currency: audit.currency, totals: audit.totals, retries: audit.replacements,
    agents: group(sessions, "agent"), runs: group(sessions, "runId"),
    steps: group(sessions, "step"), models: audit.models, sessions,
  };
  if (audit.budget) {
    report.budget = !settled && audit.budget.state !== "reached"
      ? { limit: audit.budget.limit, state: "unknown", remaining: null } : audit.budget;
  }
  return report;
}
