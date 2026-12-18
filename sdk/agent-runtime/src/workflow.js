// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
export { compareWorkflows } from "./workflow-diff.js";
export { workflowHistory } from "./workflow-history.js";
export { analyzeWorkflow } from "./workflow-analysis.js";
export { preflightWorkflow } from "./workflow-preflight.js";
import { prepareRetry, retryState } from "./workflow-retry.js";
import { settleRetry } from "./workflow-settlement.js";
import { fundRetry } from "./workflow-funding.js";
import { collectWorkflowUsage } from "./workflow-usage.js";
import { inspectInventory } from "./workflow-reconcile.js";
import { evaluatePolicy } from "./workflow-analysis.js";
import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { resolve } from "node:path";
import { compile, digest } from "./workflow-plan.js";
import { lock, readState, save } from "./workflow-store.js";

export class WorkflowPolicyError extends Error {
  constructor(report) {
    super("workflow policy rejected the plan");
    this.name = "WorkflowPolicyError";
    this.report = report;
  }
}

const terminal = new Set(["completed", "failed", "cancelled", "expired", "skipped"]);
const attached = job => job.status === "starting" || job.status === "running";

export function validateWorkflow(source) {
  const { steps, concurrency, agentLimits, layers } = compile(source);
  return { steps: steps.length, concurrency, agentLimits, layers };
}

export function workflowStatus(path) {
  const { runId, jobs, policyHash, parentRunId, fundingReview } = readState(path);
  const receipt = {};
  if (fundingReview) {
    const { reviewHash, currency, spentMicros, reservedMicros, limitMicros } = fundingReview;
    receipt.fundingReview = { reviewHash, currency, spentMicros, reservedMicros, limitMicros };
  }
  return { runId, ...receipt, ...(parentRunId && { parentRunId }), ...(policyHash && { policyHash }), jobs: jobs.map(({ id, agent, status, sessionId, blockedBy }) =>
    ({ id, agent, status, sessionId, blockedBy })) };
}

function openRun(path, plan, endpoint, resume, policyHash) {
  const fingerprint = digest(policyHash ? [endpoint, plan, policyHash] : [endpoint, plan]);
  if (resume) {
    const state = readState(path);
    if (state.policyHash !== policyHash) throw new Error("checkpoint policy mismatch");
    if (state.fingerprint !== fingerprint || state.jobs.length !== plan.steps.length ||
        state.jobs.some((job, i) => job.id !== plan.steps[i].id || job.agent !== plan.steps[i].agent ||
          !(terminal.has(job.status) || attached(job) || job.status === "queued") ||
          (job.status === "running" && !job.sessionId))) {
      throw new Error("checkpoint does not match this workflow and endpoint");
    }
    return state;
  }
  if (lstatSync(path, { throwIfNoEntry: false })) throw new Error("checkpoint exists, use resume");
  const jobs = plan.steps.map(({ id, agent }) => ({ id, agent, status: "queued" }));
  const state = { version: 1, runId: randomUUID(), fingerprint, jobs, policyHash };
  save(path, state);
  return state;
}

// No session calls. A new checkpoint needs an explicit resume to start work.
export function retryWorkflow(client, source, { checkpoint, destination, steps, policy }) {
  const plan = compile(source);
  const evaluation = policy === undefined ? undefined : evaluatePolicy(plan, policy);
  if (evaluation && !evaluation.report.passed) throw new WorkflowPolicyError(evaluation.report);
  const path = resolve(checkpoint);
  const target = destination === undefined ? undefined : resolve(destination);
  if (target === path) throw new Error("retry requires a separate checkpoint");
  const release = target ? lock(path) : undefined;
  try {
    const state = openRun(path, plan, client.baseUrl, true, evaluation?.report.policyHash);
    const { report, actions } = prepareRetry(plan, state, steps);
    if (!target) return report;
    if (!report.sessions) throw new Error("no steps selected for retry");
    const unlock = lock(target);
    try {
      const next = retryState(plan, state, actions);
      save(target, next, true);
      return { ...report, runId: next.runId };
    } finally {
      unlock();
    }
  } finally {
    release?.();
  }
}

export async function settleWorkflowRetry(client, source, { checkpoint, policy, priceFile, signal }) {
  signal?.throwIfAborted();
  const plan = compile(source);
  const evaluation = policy === undefined ? undefined : evaluatePolicy(plan, policy);
  if (evaluation && !evaluation.report.passed) throw new WorkflowPolicyError(evaluation.report);
  const state = openRun(resolve(checkpoint), plan, client.baseUrl, true, evaluation?.report.policyHash);
  return settleRetry(client, plan, state, requestFor, priceFile, signal);
}

export async function fundWorkflowRetry(client, source, options) {
  options.signal?.throwIfAborted();
  const plan = compile(source);
  const evaluation = options.policy === undefined ? undefined : evaluatePolicy(plan, options.policy);
  if (evaluation && !evaluation.report.passed) throw new WorkflowPolicyError(evaluation.report);
  const endpoint = client.baseUrl;
  const load = path => openRun(path, plan, endpoint, true, evaluation?.report.policyHash);
  return fundRetry(client, plan, load, requestFor, options);
}

export async function workflowUsage(client, source, { checkpoints, policy, priceFile, budget, signal }) {
  signal?.throwIfAborted();
  const plan = compile(source);
  const evaluation = policy === undefined ? undefined : evaluatePolicy(plan, policy);
  if (evaluation && !evaluation.report.passed) throw new WorkflowPolicyError(evaluation.report);
  const load = path => openRun(path, plan, client.baseUrl, true, evaluation?.report.policyHash);
  return collectWorkflowUsage(client, plan, checkpoints, load, requestFor, { priceFile, budget, signal });
}

function requestFor(step, jobs, runId) {
  const { id, priority, needs, collect, ...request } = step;
  request.request_id = "workflow:" + runId + ":" + id;
  if (collect.length) {
    const results = Object.fromEntries(collect.map(key => [key, jobs.get(key).value]));
    request.input = { input: step.input ?? null, results };
  }
  return request;
}

// A preview reads one atomic snapshot. Applying always re-reads under
// the runner lock and saves all newly identified sessions in one rename.
export async function reconcileWorkflow(client, source, { checkpoint, policy, signal, apply = false }) {
  if (typeof apply !== "boolean") throw new TypeError("apply must be a boolean");
  signal?.throwIfAborted();
  const plan = compile(source);
  const evaluation = policy === undefined ? undefined : evaluatePolicy(plan, policy);
  if (evaluation && !evaluation.report.passed) throw new WorkflowPolicyError(evaluation.report);
  const path = resolve(checkpoint);
  const release = apply ? lock(path) : undefined;
  try {
    const state = openRun(path, plan, client.baseUrl, true, evaluation?.report.policyHash);
    const pending = state.jobs.some(job => attached(job) || job.status === "queued");
    const inventory = pending ? await client.sessions.list() : [];
    signal?.throwIfAborted();
    const report = inspectInventory(plan, state, inventory, requestFor);
    if (!apply || !report.ready || !report.rows.some(row => row.action === "attach")) return report;
    for (const [index, row] of report.rows.entries()) {
      if (row.action === "attach") {
        Object.assign(state.jobs[index], { sessionId: row.sessionId, status: "running" });
      }
    }
    save(path, state);
    report.applied = true;
    return report;
  } finally {
    release?.();
  }
}

async function execute(client, step, job, jobs, runId, persist, signal, pin, checkUser) {
  const request = requestFor(step, jobs, runId);
  signal.throwIfAborted();
  // Persist intent before POST. On a lost response the runtime can return
  // the original session for this exact agent, request_id and input.
  if (job.status === "queued") {
    job.status = "starting";
    persist();
  }
  const session = job.sessionId
    ? await client.sessions.get(job.sessionId)
    : pin ? await client.sessions.createVerified(request, pin) : await client.sessions.create(request);
  if (checkUser && session.user_id !== step.user_id) {
    throw new Error("unexpected session user for step " + step.id);
  }
  if (pin && session.agent_version !== pin.slice(0, 12)) {
    throw new Error("unexpected deployment for step " + step.id);
  }
  if (!session.id || session.agent !== step.agent || session.request_id !== request.request_id ||
      (job.sessionId && session.id !== job.sessionId)) {
    throw new Error("unexpected session identity for step " + step.id);
  }
  job.sessionId = session.id;
  job.status = "running";
  persist();
  signal.throwIfAborted();

  // The runtime can close SSE between the final journal read and the
  // terminal status check. Replay once on a clean EOF with no result.
  for (let pass = 0; pass < 2; pass++) {
    for await (const event of session.events({ signal })) {
      switch (event.kind) {
        case "session.result":
          job.value = event.data;
          job.status = "completed";
          break;
        case "session.failed":
        case "session.cancelled":
        case "session.expired":
          job.status = event.kind.slice("session.".length);
          break;
        default:
          continue;
      }
      persist();
      return;
    }
  }
  throw new Error("missing terminal event for " + step.id + ", resume to reconnect");
}

async function schedule(client, plan, state, persist, signal, checkedSteps) {
  const jobs = new Map(state.jobs.map(job => [job.id, job]));
  const active = new Map();
  const controller = new AbortController();
  const stop = () => controller.abort(signal.reason);
  signal?.addEventListener("abort", stop, { once: true });
  const ordered = [...plan.steps].sort((a, b) => b.priority - a.priority);
  // Reattach outstanding work before allocating slots to new sessions.
  const recovering = ordered.filter(step => attached(jobs.get(step.id)));
  const queue = [...recovering, ...ordered.filter(step => jobs.get(step.id).status === "queued")];

  try {
    signal?.throwIfAborted();
    while (queue.length || active.size) {
      controller.signal.throwIfAborted();
      let skipped = false;
      for (const step of [...queue]) {
        if (active.size >= plan.concurrency) break;
        const job = jobs.get(step.id);
        const prerequisites = step.needs.map(id => jobs.get(id));
        if (!prerequisites.every(item => terminal.has(item.status))) continue;
        const blocked = prerequisites.filter(item => item.status !== "completed");
        if (blocked.length) {
          job.status = "skipped";
          job.blockedBy = blocked.map(item => item.id);
          queue.splice(queue.indexOf(step), 1);
          persist();
          skipped = true;
          continue;
        }
        const busy = [...active.keys()].filter(item => item.agent === step.agent).length;
        if (Object.hasOwn(plan.agentLimits, step.agent) && busy >= plan.agentLimits[step.agent]) continue;
        queue.splice(queue.indexOf(step), 1);
        const work = execute(client, step, job, jobs, state.runId, persist, controller.signal,
          plan.digests?.[step.agent], checkedSteps?.has(step.id))
          .catch(error => controller.abort(error))
          .finally(() => active.delete(step));
        active.set(step, work);
      }
      if (skipped) continue;
      if (active.size) await Promise.race(active.values());
      else if (queue.length) throw new Error("inconsistent workflow checkpoint");
    }
    controller.signal.throwIfAborted();
  } finally {
    controller.abort();
    await Promise.allSettled(active.values());
    signal?.removeEventListener("abort", stop);
  }
}

export async function runWorkflow(client, source, { checkpoint, resume = false, signal, policy }) {
  const plan = compile(source);
  signal?.throwIfAborted();
  const evaluation = policy === undefined ? undefined : evaluatePolicy(plan, policy);
  if (evaluation && !evaluation.report.passed) throw new WorkflowPolicyError(evaluation.report);
  const path = resolve(checkpoint);
  const release = lock(path);
  try {
    const state = openRun(path, plan, client.baseUrl, resume, evaluation?.report.policyHash);
    await schedule(client, evaluation?.plan ?? plan, state, () => save(path, state), signal,
      evaluation?.checkedSteps);
    return { runId: state.runId, jobs: state.jobs };
  } finally {
    release();
  }
}

export { briefStatus, briefUsage, inspectBriefWorkers, runCheckpointedBrief } from "./brief-recovery.js";

export { analyzeMission, reviewMissionFunding, missionUsage, previewMission, runMission } from "./mission.js";
export { missionSnapshot } from "./mission-monitor.js";
export { renderMissionDashboard } from "./mission-dashboard.js";
export { MissionBudgetError } from "./mission-budget.js";
export { missionFleet } from "./mission-fleet.js";
export { renderMissionFleet } from "./mission-fleet-html.js";
export { captureMissionFleet, compareMissionFleet } from "./mission-fleet-diff.js";
export { preflightMission } from "./mission.js";
export { MissionReadinessError } from "./mission-preflight.js";
