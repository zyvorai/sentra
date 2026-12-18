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
      Object.keys(spend).some(key => !["limitMicros", "reserveMicros", "agents", "priceFile"].includes(key)) ||
      !positive(spend.limitMicros) || !positive(spend.reserveMicros) ||
      typeof spend.priceFile?.currency !== "string" || !/^[A-Z]{3}$/.test(spend.priceFile.currency) ||
      !rates(spend.priceFile).size) throw new TypeError("invalid retry spending settings");
  const { agents = {} } = spend;
  const names = new Set(plan.steps.map(step => step.agent));
  if (!agents || typeof agents !== "object" || Array.isArray(agents) ||
      Object.entries(agents).some(([name, amount]) => !names.has(name) || !positive(amount))) {
    throw new TypeError("invalid agent reserve");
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
  const { checkpoint, history = [], destination, spend, signal, steps } = options;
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
  let spentMicros = 0;
  try {
    for (const session of usage.sessions) spentMicros = sum(spentMicros, sessionCharge(session));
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
  const result = { ...report, ...reservation, currency: usage.currency, limitMicros, spentMicros,
    projectedMicros, remainingMicros: projectedMicros === null ? null : limitMicros - projectedMicros,
    reasons, status: reasons.length ? "blocked" : "preview" };
  if (!target || reasons.length) return result;
  const next = retryState(plan, state, actions);
  publish(snapshots, target, next);
  return { ...result, status: "prepared", runId: next.runId };
}
