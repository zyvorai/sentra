// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { randomUUID } from "node:crypto";

const retryable = new Set(["failed", "expired", "cancelled"]);

// Walk in dependency order so a join only becomes eligible when every
// upstream failure has been selected. Keep output in declaration order.
export function prepareRetry(plan, state, steps) {
  const jobs = new Map(state.jobs.map(job => [job.id, job]));
  const definitions = new Map(plan.steps.map(step => [step.id, step]));
  if (state.jobs.some(job => !retryable.has(job.status) &&
      job.status !== "completed" && job.status !== "skipped")) {
    throw new Error("finish or reconcile the original workflow before retrying");
  }
  if (steps === undefined) {
    steps = state.jobs.filter(job => ["failed", "expired"].includes(job.status)).map(job => job.id);
  }
  if (!Array.isArray(steps) || new Set(steps).size !== steps.length ||
      steps.some(id => !retryable.has(jobs.get(id)?.status))) {
    throw new TypeError("select unique failed, expired or cancelled step IDs");
  }
  const selected = new Set(steps);
  const blockers = new Map();
  const actions = new Map();
  for (const layer of plan.layers) {
    for (const id of layer) {
      const job = jobs.get(id);
      const { needs } = definitions.get(id);
      const skipped = needs.some(dep => jobs.get(dep).status !== "completed");
      if (skipped !== (job.status === "skipped")) {
        throw new Error("inconsistent workflow dependencies");
      }
      const causes = new Set();
      for (const dep of needs) {
        for (const cause of blockers.get(dep)) causes.add(cause);
      }
      let action;
      if (job.status === "completed") {
        if (!Object.hasOwn(job, "value") || !job.sessionId) throw new Error("missing completed result");
        action = "reuse";
      } else if (skipped) {
        action = causes.size ? "blocked" : "unblock";
      } else if (selected.has(id)) {
        action = "retry";
      } else {
        causes.add(id);
        action = "retain";
      }
      blockers.set(id, causes);
      actions.set(id, action);
    }
  }
  const rows = state.jobs.map(({ id, agent, status }) => ({
    id, agent, status, action: actions.get(id), causes: [...blockers.get(id)],
  }));
  const report = { parentRunId: state.runId, rows, sessions: rows.filter(row =>
    row.action === "retry" || row.action === "unblock").length };
  return { report, actions };
}

export function retryState(plan, state, actions) {
  const jobs = state.jobs.map((job, i) => {
    const { id, agent } = job;
    switch (actions.get(id)) {
      case "retry":
      case "unblock":
        return { id, agent, status: "queued" };
      case "blocked":
        return { id, agent, status: "skipped", blockedBy: plan.steps[i].needs.filter(dep =>
          ["retain", "blocked"].includes(actions.get(dep))) };
      default:
        return job;
    }
  });
  return { version: 1, runId: randomUUID(), parentRunId: state.runId,
    fingerprint: state.fingerprint, policyHash: state.policyHash, jobs };
}
