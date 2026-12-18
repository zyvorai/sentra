// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { collectAuditUsage } from "./audit-usage.js";
import { sessionCharge, MissionBudgetError } from "./mission-budget.js";
import { inputDigest } from "./mission-usage.js";
import { digest } from "./workflow-plan.js";
import { verifyWorkflowSession } from "./workflow-usage.js";

const valid = n => Number.isSafeInteger(n) && n >= 0;
function check(condition) {
  if (!condition) throw new Error("invalid retry funding receipt");
}

function plus(a, b) {
  if (!valid(a + b)) throw new RangeError("settlement overflow");
  return a + b;
}

function validate(state, priceFile) {
  const receipt = state.fundingReview;
  if (!receipt?.details) throw new Error("settlement requires a funded retry with step allocations");
  const { allocations, limits, priceHash } = receipt.details;
  check(state.parentRunId && Array.isArray(allocations) && allocations.length && Array.isArray(limits) &&
    valid(receipt.spentMicros) && valid(receipt.reservedMicros) && valid(receipt.limitMicros) &&
    receipt.spentMicros + receipt.reservedMicros <= receipt.limitMicros);
  if (!priceFile || receipt.currency !== priceFile.currency || priceHash !== digest(priceFile)) {
    throw new Error("settlement requires the original price file");
  }
  const steps = new Map(), caps = new Map();
  const agents = new Set(state.jobs.map(job => job.agent));
  let reserved = 0;
  for (const { id, reservedMicros } of allocations) {
    check(!steps.has(id) && valid(reservedMicros) && reservedMicros > 0);
    steps.set(id, reservedMicros);
    reserved = plus(reserved, reservedMicros);
  }
  check(reserved === receipt.reservedMicros);
  for (const { agent, limitMicros, spentMicros } of limits) {
    check(agents.has(agent) && !caps.has(agent) && valid(limitMicros) && valid(spentMicros) &&
      spentMicros <= limitMicros && spentMicros <= receipt.spentMicros);
    caps.set(agent, { limitMicros, spentMicros });
  }
  return { steps, caps };
}

function summarize(rows, reservedMicros, previousMicros, limitMicros) {
  const knownMicros = rows.reduce((total, row) => plus(total, row.actualMicros ?? 0), 0);
  const complete = rows.every(row => row.actualMicros !== null);
  const total = plus(previousMicros, knownMicros);
  return { reservedMicros, previousMicros, limitMicros, knownMicros,
    actualMicros: complete ? knownMicros : null,
    varianceMicros: complete ? knownMicros - reservedMicros : null,
    remainingMicros: complete && limitMicros !== null ? limitMicros - total : null,
    overReserve: knownMicros > reservedMicros, overLimit: limitMicros !== null && total > limitMicros };
}

// A funded child carries completed and failed sessions from its parent.
// Only steps queued at preparation belong to this receipt.
export async function settleRetry(client, plan, state, requestFor, priceFile, signal) {
  const { steps, caps } = validate(state, priceFile);
  const jobs = new Map(state.jobs.map(job => [job.id, job]));
  const seen = new Set(), entries = [], rows = [];
  for (const step of plan.steps) {
    const job = jobs.get(step.id);
    const { id, agent, sessionId, status } = job;
    if (sessionId !== undefined) {
      check(typeof sessionId === "string" && sessionId && !seen.has(sessionId));
      seen.add(sessionId);
    }
    if (!steps.has(id)) {
      check(!["queued", "starting", "running"].includes(status));
      continue;
    }
    const row = { id, agent, status, reservedMicros: steps.get(id), actualMicros: null, issues: [] };
    rows.push(row);
    if (["skipped", "queued", "starting"].includes(status)) {
      check(sessionId === undefined);
      if (status === "skipped") row.actualMicros = 0;
      else row.issues.push(status === "queued" ? "queued" : "unconfirmed");
      continue;
    }
    check(sessionId && step.needs.every(key => jobs.get(key).status === "completed"));
    const request = requestFor(step, jobs, state.runId);
    entries.push({ row, sessionId, step: id, role: agent, agent, attempt: 1, status,
      runId: state.runId, pin: plan.digests?.[agent],
      expected: { input: inputDigest(request.input ?? null), user: step.user_id,
        start: step.start_policy ?? "prefer-warm" } });
  }
  check(rows.length === steps.size);
  const audit = await collectAuditUsage(client, state.runId, entries, verifyWorkflowSession, { priceFile, signal });
  for (const [index, session] of audit.sessions.entries()) {
    const { row } = entries[index];
    row.issues.push(...session.issues);
    if (row.status === "running" && !row.issues.includes("active")) row.issues.push("pending_replay");
    if (row.issues.length) continue;
    try {
      row.actualMicros = sessionCharge(session);
    } catch (error) {
      if (!(error instanceof MissionBudgetError)) throw error;
      row.issues.push(error.reason);
    }
  }
  const { reviewHash, currency, reservedMicros, spentMicros, limitMicros } = state.fundingReview;
  const totals = summarize(rows, reservedMicros, spentMicros, limitMicros);
  const names = new Set([...rows.map(row => row.agent), ...caps.keys()]);
  const agents = [...names].map(agent => {
    const group = rows.filter(row => row.agent === agent);
    const reserve = group.reduce((sum, row) => plus(sum, row.reservedMicros), 0);
    const cap = caps.get(agent);
    const summary = summarize(group, reserve, cap?.spentMicros ?? 0, cap?.limitMicros ?? null);
    return { agent, ...summary, previousMicros: cap?.spentMicros ?? null };
  });
  const complete = totals.actualMicros !== null;
  const passed = complete && !totals.overReserve && !totals.overLimit &&
    agents.every(agent => !agent.overLimit && !agent.overReserve);
  return { runId: state.runId, reviewHash, currency, complete, passed, totals, agents, steps: rows };
}
