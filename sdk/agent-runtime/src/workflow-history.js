// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { readState } from "./workflow-store.js";
import { digest } from "./workflow-plan.js";

const failures = new Set(["failed", "cancelled", "expired"]);
const pending = new Set(["starting", "running", "queued"]);
const metrics = ["sessions", "retries", "unconfirmed", "branches", "overlaps"];
const validId = value => typeof value === "string" && value.length > 0;
const validHash = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

function check(condition) {
  if (!condition) throw new Error("inconsistent workflow history");
}

// Keep only identifiers and comparison data in memory between files.
function snapshot(state) {
  const { runId, parentRunId, fingerprint, policyHash, jobs } = state;
  check(validId(runId) && (parentRunId === undefined || validId(parentRunId)) &&
    validHash(fingerprint) && (policyHash === undefined || validHash(policyHash)) &&
    jobs.length > 0 && jobs.length <= 256);
  const ids = new Set();
  const steps = jobs.map(job => {
    check(job && validId(job.id) && validId(job.agent) && !ids.has(job.id));
    ids.add(job.id);
    const { id, agent, status, sessionId } = job;
    const completed = status === "completed";
    check(completed || failures.has(status) || pending.has(status) || status === "skipped");
    check(completed || failures.has(status) || status === "running"
      ? validId(sessionId) : sessionId === undefined);
    check(!completed || Object.hasOwn(job, "value"));
    return { id, agent, status, sessionId, result: completed ? digest(job.value) : undefined };
  });
  return { runId, parentRunId, fingerprint, policyHash, steps, children: [] };
}

function order(paths, load) {
  const nodes = new Map();
  for (const path of paths) {
    const node = snapshot(load(path));
    check(!nodes.has(node.runId));
    nodes.set(node.runId, node);
  }
  const roots = [...nodes.values()].filter(node => !node.parentRunId);
  check(roots.length === 1);
  const [root] = roots;
  for (const node of nodes.values()) {
    check(node.fingerprint === root.fingerprint && node.policyHash === root.policyHash &&
      node.steps.length === root.steps.length);
    if (!node.parentRunId) continue;
    const parent = nodes.get(node.parentRunId);
    check(parent && parent.steps.every(step => !pending.has(step.status)));
    parent.children.push(node.runId);
  }
  const queue = [root];
  for (const node of queue) {
    for (const id of node.children.sort()) queue.push(nodes.get(id));
  }
  check(queue.length === nodes.size);
  return { queue, nodes };
}

function counters() {
  return { sessions: 0, retries: 0, recovered: 0, failed: 0, unconfirmed: 0, reused: 0 };
}

export function workflowHistory(paths, limits = {}) {
  return inspectHistory(paths, limits, readState);
}

// The usage reader supplies endpoint-checked snapshots and records only
// new admissions. Finish validating every branch before any network I/O.
export function inspectHistory(paths, limits, load, onEntry) {
  if (!Array.isArray(paths) || !paths.length || paths.some(path => !validId(path))) {
    throw new TypeError("expected workflow checkpoint paths");
  }
  if (!limits || typeof limits !== "object" || Array.isArray(limits) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(limits)) ||
      Object.entries(limits).some(([key, n]) => !metrics.includes(key) || !Number.isSafeInteger(n) || n < 0)) {
    throw new TypeError("invalid workflow history limits");
  }
  const { queue, nodes } = order(paths, load);
  const totals = { ...counters(), branches: 0, overlaps: 0 };
  const seen = new Set(), agents = new Map(), overlaps = [], siblings = new Map();
  const runs = [];
  for (const node of queue) {
    const { runId, parentRunId, steps, children } = node;
    const parent = nodes.get(parentRunId);
    const run = { runId, parentRunId: parentRunId ?? null, leaf: !children.length,
      ...counters(), completed: 0, pending: 0, skipped: 0, retained: 0 };
    if (run.leaf) totals.branches++;
    for (const [index, step] of steps.entries()) {
      const { id, agent, status, sessionId } = step;
      const prior = parent?.steps[index];
      if (prior) check(prior.id === id && prior.agent === agent);
      if (!agents.has(agent)) agents.set(agent, { agent, ...counters() });
      const increment = key => {
        run[key]++;
        totals[key]++;
        agents.get(agent)[key]++;
      };
      if (status === "completed") run.completed++;
      if (pending.has(status)) run.pending++;
      if (prior?.status === "completed") {
        check(status === "completed" && prior.sessionId === sessionId && prior.result === step.result);
        increment("reused");
        continue;
      }
      if (status === "skipped") {
        check(!prior || prior.status === "skipped");
        run.skipped++;
        continue;
      }
      if (sessionId && prior?.sessionId === sessionId) {
        check(failures.has(status) && prior.status === status);
        run.retained++;
        continue;
      }
      if (sessionId || status === "starting") {
        onEntry?.(runId, step, !!prior && failures.has(prior.status));
      }
      if (status === "starting") increment("unconfirmed");
      if (!sessionId) continue;
      check(!seen.has(sessionId));
      seen.add(sessionId);
      increment("sessions");
      if (failures.has(status)) increment("failed");
      if (prior && failures.has(prior.status)) {
        increment("retries");
        if (status === "completed") increment("recovered");
      }
      if (parent && parent.children.length > 1) {
        const key = JSON.stringify([parentRunId, id]);
        if (!siblings.has(key)) siblings.set(key, { parentRunId, step: id, runs: [] });
        siblings.get(key).runs.push(runId);
      }
    }
    runs.push(run);
  }
  for (const group of siblings.values()) if (group.runs.length > 1) overlaps.push(group);
  totals.overlaps = overlaps.length;
  const violations = metrics.filter(key => Object.hasOwn(limits, key) && totals[key] > limits[key])
    .map(metric => ({ metric, actual: totals[metric], maximum: limits[metric] }));
  return { rootRunId: queue[0].runId, guarded: !!queue[0].policyHash, totals, runs,
    agents: [...agents.values()], overlaps, violations, passed: !violations.length };
}
