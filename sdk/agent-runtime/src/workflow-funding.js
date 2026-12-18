// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { resolve } from "node:path";
import { rates } from "./audit-usage.js";
import { sessionCharge, MissionBudgetError } from "./mission-budget.js";
import { prepareRetry, retryState } from "./workflow-retry.js";
import { digest } from "./workflow-plan.js";
import { lock, readState, save } from "./workflow-store.js";
import { collectWorkflowUsage } from "./workflow-usage.js";

const positive = n => Number.isSafeInteger(n) && n > 0;
function sum(left, right) {
  const value = left + right;
  if (!Number.isSafeInteger(value)) throw new RangeError("retry budget overflow");
  return value;
}

function reserves(plan, rows, spend) {
  if (!spend || typeof spend !== "object" || Array.isArray(spend) ||
      Object.keys(spend).some(key => !["limitMicros", "reserveMicros", "agents", "agentLimitsMicros", "priceFile"].includes(key)) ||
      !positive(spend.limitMicros) || !positive(spend.reserveMicros) ||
      typeof spend.priceFile?.currency !== "string" || !/^[A-Z]{3}$/.test(spend.priceFile.currency) ||
      !rates(spend.priceFile).size) throw new TypeError("invalid retry spending settings");
  const { agents = {} } = spend;
  const names = new Set(plan.steps.map(step => step.agent));
  if (!agents || typeof agents !== "object" || Array.isArray(agents) ||
      Object.entries(agents).some(([name, amount]) => !names.has(name) || !positive(amount))) {
    throw new TypeError("invalid agent reserve");
  }
  const { agentLimitsMicros = {} } = spend;
  if (!agentLimitsMicros || typeof agentLimitsMicros !== "object" || Array.isArray(agentLimitsMicros) ||
      Object.entries(agentLimitsMicros).some(([name, value]) => !names.has(name) || !positive(value))) {
    throw new TypeError("invalid agent spending limit");
  }
  const groups = new Map();
  let reservedMicros = 0;
  for (const { agent, action } of rows) {
    if (action !== "retry" && action !== "unblock") continue;
    const amount = Object.hasOwn(agents, agent) ? agents[agent] : spend.reserveMicros;
    if (!groups.has(agent)) groups.set(agent, { agent, sessions: 0, reservedMicros: 0 });
    const group = groups.get(agent);
    group.sessions++;
    group.reservedMicros = sum(group.reservedMicros, amount);
    reservedMicros = sum(reservedMicros, amount);
  }
  return { reservedMicros, agents: [...groups.values()] };
}

// Recheck the local snapshots under ordered locks after the network reads.
// Never hold the runner locks while waiting on the runtime.
function publish(snapshots, target, next) {
  const releases = [];
  try {
    for (const path of [...snapshots.keys(), target].sort()) releases.push(lock(path));
    for (const [path, hash] of snapshots) {
      if (digest(readState(path)) !== hash) throw new Error("workflow changed during funding review");
    }
    save(target, next, true);
  } finally {
    for (const release of releases.reverse()) release();
  }
}

export async function fundRetry(client, plan, load, requestFor, options) {
  const { checkpoint, history = [], destination, signal, steps, expectedReviewHash } = options;
  if (expectedReviewHash !== undefined && (typeof expectedReviewHash !== "string" ||
      !/^[0-9a-f]{64}$/.test(expectedReviewHash))) throw new TypeError("invalid funding review hash");
  // Keep all settings stable while audit requests are outstanding.
  const spend = structuredClone(options.spend);
  if (!Array.isArray(history)) throw new TypeError("expected checkpoint history");
  const source = resolve(checkpoint);
  const paths = [source, ...history.map(path => resolve(path))];
  const target = destination === undefined ? undefined : resolve(destination);
  if (paths.includes(target) || new Set(paths).size !== paths.length) {
    throw new TypeError("expected distinct checkpoint paths");
  }
  const state = load(source);
  const { report, actions } = prepareRetry(plan, state, steps);
  const reservation = reserves(plan, report.rows, spend);
  const { limitMicros, priceFile } = spend;
  const snapshots = new Map();
  const snapshot = path => {
    const current = path === source ? state : load(path);
    snapshots.set(path, digest(current));
    return current;
  };
  const usage = await collectWorkflowUsage(client, plan, paths, snapshot, requestFor, { priceFile, signal });
  signal?.throwIfAborted();
  const reasons = [];
  if (!report.sessions) reasons.push("no_work");
  if (!usage.settled) reasons.push("unsettled");
  const charges = new Map();
  let spentMicros = 0;
  try {
    for (const session of usage.sessions) {
      const charge = sessionCharge(session);
      spentMicros = sum(spentMicros, charge);
      charges.set(session.agent, sum(charges.get(session.agent) ?? 0, charge));
    }
  } catch (error) {
    if (!(error instanceof MissionBudgetError)) throw error;
    spentMicros = null;
    reasons.push(error.reason);
  }
  if (usage.partial && spentMicros !== null) {
    spentMicros = null;
    reasons.push("incomplete_audit");
  }
  const projectedMicros = spentMicros === null ? null : sum(spentMicros, reservation.reservedMicros);
  if (projectedMicros !== null && projectedMicros > limitMicros) reasons.push("insufficient_reserve");
  const reserved = new Map(reservation.agents.map(row => [row.agent, row.reservedMicros]));
  const agentBudgets = Object.entries(spend.agentLimitsMicros ?? {}).map(([agent, limitMicros]) => {
    const cost = spentMicros === null ? null : charges.get(agent) ?? 0;
    const reserve = reserved.get(agent) ?? 0;
    const projection = cost === null ? null : sum(cost, reserve);
    return { agent, limitMicros, spentMicros: cost, reservedMicros: reserve,
      projectedMicros: projection, remainingMicros: projection === null ? null : limitMicros - projection };
  });
  if (agentBudgets.some(row => row.remainingMicros !== null && row.remainingMicros < 0)) {
    reasons.push("agent_limit");
  }
  // Bind the review to the exact checkpoint contents, settings and observed usage.
  // Exclude file locations so a reviewed set can move between machines.
  const reviewHash = digest(["workflow-funding-v1", [...snapshots.values()].sort(), report, spend, usage]);
  if (expectedReviewHash !== undefined && reviewHash !== expectedReviewHash) reasons.push("review_changed");
  const result = { ...report, ...reservation, agentBudgets, reviewHash, currency: usage.currency, limitMicros, spentMicros,
    projectedMicros, remainingMicros: projectedMicros === null ? null : limitMicros - projectedMicros,
    reasons, status: reasons.length ? "blocked" : "preview" };
  if (!target || reasons.length) return result;
  const next = retryState(plan, state, actions);
  next.fundingReview = { reviewHash, currency: usage.currency, spentMicros,
    reservedMicros: reservation.reservedMicros, limitMicros };
  next.fundingReview.details = {
    priceHash: digest(priceFile),
    allocations: next.jobs.filter(job => job.status === "queued").map(({ id, agent }) => ({
      id, reservedMicros: Object.hasOwn(spend.agents ?? {}, agent) ? spend.agents[agent] : spend.reserveMicros,
    })),
    limits: agentBudgets.map(({ agent, limitMicros, spentMicros }) => ({ agent, limitMicros, spentMicros })),
  };
  publish(snapshots, target, next);
  return { ...result, status: "prepared", runId: next.runId };
}
