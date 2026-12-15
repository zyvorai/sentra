// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { missionSnapshot } from "./mission-monitor.js";

const active = new Set(["planning", "running", "plan_review", "delivery_review"]);
const limits = ["incomplete", "stale", "waiting", "blocked", "failed", "rejected",
  "withheld", "retries", "revisions", "paused", "overBudget"];
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

function check(ok, message) {
  if (!ok) throw new TypeError(message);
}

function add(a, b) {
  const sum = a + b;
  if (!Number.isSafeInteger(sum)) throw new RangeError("fleet total exceeds safe integer range");
  return sum;
}

// Follow failed prerequisites backwards. Sets avoid counting the same
// descendant twice when two branches merge below a common root.
function blockers(view) {
  const roots = new Map(), impacted = new Map();
  for (const task of [...view.tasks].sort((a, b) => a.layer - b.layer)) {
    if (["failed", "rejected", "withheld"].includes(task.status)) {
      roots.set(task.id, new Set([task.id]));
      impacted.set(task.id, { taskId: task.id, cause: task.status, blocked: [] });
    } else if (task.status === "blocked") {
      const parents = new Set(task.blockedBy.flatMap(id => [...(roots.get(id) ?? [])]));
      check(parents.size > 0, "blocked task has no recorded cause");
      roots.set(task.id, parents);
      for (const id of parents) impacted.get(id).blocked.push(task.id);
    }
  }
  return [...impacted.values()].sort((a, b) => b.blocked.length - a.blocked.length || compare(a.taskId, b.taskId));
}

function describe(view, now, staleAfterMs) {
  const { phase, counts, spend, updatedAt } = view;
  const ageMs = now - Date.parse(updatedAt);
  const flags = [];
  const waiting = view.tasks.filter(t => t.status === "awaiting_handoff").map(t => t.id);
  const reviewing = phase === "plan_review" || phase === "delivery_review";
  const open = active.has(phase);
  if (phase === "completed") {
    check(view.tasks.length > 0 && counts.accepted === view.tasks.length, "inconsistent completed mission");
  }
  if (phase === "interrupted" || phase === "declined" || phase === "needs_review") flags.push(phase);
  if (phase === "budget_paused" || phase === "funded") flags.push(phase);
  if (spend && spend.spentMicros > spend.limitMicros) flags.push("over_budget");
  if (reviewing) flags.push(phase);
  if (open && waiting.length) flags.push("handoff_review");
  if (ageMs < 0) flags.push("clock_skew");
  if (open && ageMs >= staleAfterMs) flags.push("stale");
  if (counts.failed || counts.rejected || counts.withheld) flags.push("task_issue");
  return {
    runId: view.runId, phase, updatedAt, ageMs, flags,
    pendingHandoffs: open ? waiting : [], blockers: blockers(view),
    tasks: view.tasks.length, accepted: counts.accepted, sessions: view.sessions.length,
    retries: view.retries, revisions: view.revisions, remaining: view.remaining,
    ...(spend && { spend }),
  };
}

export function missionFleet(checkpoints, options = {}) {
  check(Array.isArray(checkpoints) && checkpoints.length && checkpoints.length <= 500, "expected 1–500 checkpoints");
  check(options && typeof options === "object" && !Array.isArray(options) &&
    Object.keys(options).every(key => ["now", "staleAfterMs", "thresholds"].includes(key)), "invalid fleet options");
  const { now = Date.now(), staleAfterMs = 900000, thresholds = {} } = options;
  check(Number.isSafeInteger(now) && Number.isFinite(new Date(now).getTime()) &&
    Number.isSafeInteger(staleAfterMs) && staleAfterMs > 0, "invalid fleet time");
  check(thresholds && typeof thresholds === "object" && !Array.isArray(thresholds) &&
    Object.entries(thresholds).every(([key, value]) => limits.includes(key) &&
      Number.isSafeInteger(value) && value >= 0), "invalid fleet thresholds");

  const totals = { missions: checkpoints.length, completed: 0, tasks: 0, accepted: 0, sessions: 0,
    unguarded: 0, ...Object.fromEntries(limits.map(key => [key, 0])) };
  const runs = new Set(), deployments = new Map(), currencies = new Map(), missions = [];
  for (const checkpoint of checkpoints) {
    check(typeof checkpoint === "string" && checkpoint.trim(), "expected checkpoint path");
    const view = missionSnapshot(checkpoint);
    check(!runs.has(view.runId), "duplicate mission in fleet");
    runs.add(view.runId);
    const item = describe(view, now, staleAfterMs);
    missions.push(item);
    totals[item.phase === "completed" ? "completed" : "incomplete"]++;
    for (const key of ["tasks", "accepted", "sessions", "retries", "revisions"]) totals[key] += item[key];
    for (const key of ["blocked", "failed", "rejected", "withheld"]) totals[key] += view.counts[key];
    if (item.flags.includes("stale")) totals.stale++;
    if (item.flags.some(flag => ["plan_review", "delivery_review", "handoff_review"].includes(flag))) totals.waiting++;
    if (item.phase === "budget_paused") totals.paused++;
    if (item.flags.includes("over_budget")) totals.overBudget++;

    const seen = new Set();
    for (const session of view.sessions) {
      if (session.sessionId) {
        check(!seen.has(session.sessionId), "duplicate session in mission");
        seen.add(session.sessionId);
      }
      const { agent, role, status } = session;
      const key = role + ":" + agent;
      if (!deployments.has(key)) deployments.set(key, { role, agent, sessions: 0, retries: 0,
        failed: 0, expired: 0, cancelled: 0, completed: 0, unresolved: 0 });
      const stats = deployments.get(key);
      stats.sessions++;
      stats[status === "running" || status === "starting" ? "unresolved" : status]++;
      if (session.attempt > 1) stats.retries++;
    }

    if (!view.spend) {
      totals.unguarded++;
      continue;
    }
    const { currency, spentMicros, reservedMicros, limitMicros } = view.spend;
    if (!currencies.has(currency)) currencies.set(currency, {
      currency, missions: 0, spentMicros: 0, reservedMicros: 0, limitMicros: 0,
    });
    const group = currencies.get(currency);
    group.missions++;
    for (const [key, value] of Object.entries({ spentMicros, reservedMicros, limitMicros })) {
      group[key] = add(group[key], value);
    }
  }
  missions.sort((a, b) => Number(Boolean(b.flags.length)) - Number(Boolean(a.flags.length)) ||
    b.ageMs - a.ageMs || compare(a.runId, b.runId));
  const violations = limits.filter(key => Object.hasOwn(thresholds, key) && totals[key] > thresholds[key])
    .map(metric => ({ metric, actual: totals[metric], maximum: thresholds[metric] }));
  return {
    generatedAt: new Date(now).toISOString(), staleAfterMs, totals, violations, missions,
    currencies: [...currencies.values()].sort((a, b) => compare(a.currency, b.currency)),
    deployments: [...deployments.values()].sort((a, b) => b.failed - a.failed || b.retries - a.retries ||
      compare(a.agent, b.agent) || compare(a.role, b.role)),
  };
}
