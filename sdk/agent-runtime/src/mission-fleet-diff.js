// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { digest } from "./workflow-plan.js";
import { missionFleet } from "./mission-fleet.js";

const phases = ["planning", "plan_review", "running", "delivery_review", "completed",
  "needs_review", "declined", "interrupted", "budget_paused", "funded"];
const flags = ["interrupted", "declined", "needs_review", "budget_paused", "funded",
  "over_budget", "plan_review", "delivery_review", "clock_skew", "stale"];
const limits = ["missing", "added", "newlyFlagged", "newStale", "newWaiting", "newBlocked",
  "newFailed", "newRejected", "newWithheld", "newPaused", "newOverBudget", "newRetries", "newRevisions"];
const id = /^[a-zA-Z0-9_-]{1,64}$/;
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const count = value => Number.isSafeInteger(value) && value >= 0;
const time = value => typeof value === "string" && Number.isFinite(Date.parse(value)) &&
  new Date(value).toISOString() === value;
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

function check(valid, message = "invalid mission fleet baseline") {
  if (!valid) throw new TypeError(message);
}

function fields(value, allowed) {
  check(value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).every(key => allowed.includes(key)));
}

// A blocked task appears once, even if several upstream causes affect it.
// Keep the cause separately so a different task failing is still a change.
function project(mission) {
  const signals = new Set(mission.flags.filter(flag => flags.includes(flag)));
  for (const task of mission.pendingHandoffs) signals.add("handoff:" + task);
  for (const root of mission.blockers) {
    signals.add(root.cause + ":" + root.taskId);
    for (const child of root.blocked) signals.add("blocked:" + child);
  }
  const { runId, phase, updatedAt, sessions, retries, revisions, spend } = mission;
  return {
    runId, phase, updatedAt, sessions, retries, revisions, signals: [...signals].sort(),
    ...(spend && { currency: spend.currency, spentMicros: spend.spentMicros }),
  };
}

export function captureMissionFleet(checkpoints, options = {}) {
  fields(options, ["now", "staleAfterMs"]);
  const { generatedAt, staleAfterMs, missions } = missionFleet(checkpoints, options);
  const runs = missions.map(project).sort((a, b) => compare(a.runId, b.runId));
  const data = { version: 1, generatedAt, staleAfterMs, runs };
  return { ...data, hash: digest(data) };
}

function verify(snapshot) {
  fields(snapshot, ["version", "generatedAt", "staleAfterMs", "runs", "hash"]);
  const { version, generatedAt, staleAfterMs, runs, hash } = snapshot;
  check(version === 1 && time(generatedAt) && count(staleAfterMs) && staleAfterMs > 0 &&
    Array.isArray(runs) && runs.length > 0 && runs.length <= 500);
  const indexed = new Map();
  for (const run of runs) {
    fields(run, ["runId", "phase", "updatedAt", "sessions", "retries", "revisions", "signals", "currency", "spentMicros"]);
    check(typeof run.runId === "string" && uuid.test(run.runId) && !indexed.has(run.runId) &&
      phases.includes(run.phase) && time(run.updatedAt) &&
      [run.sessions, run.retries, run.revisions].every(count) && run.sessions <= 257 &&
      run.retries + run.revisions <= run.sessions && Array.isArray(run.signals) && run.signals.length <= 64 &&
      new Set(run.signals).size === run.signals.length);
    if (run.currency !== undefined || run.spentMicros !== undefined) {
      check(typeof run.currency === "string" && /^[A-Z]{3}$/.test(run.currency) && count(run.spentMicros));
    }
    for (const signal of run.signals) {
      check(typeof signal === "string");
      if (flags.includes(signal)) continue;
      const parts = signal.split(":");
      check(parts.length === 2 && ["failed", "blocked", "withheld", "rejected", "handoff"].includes(parts[0]) &&
        id.test(parts[1]));
    }
    indexed.set(run.runId, run);
  }
  check(hash === digest({ version, generatedAt, staleAfterMs, runs }), "fleet snapshot checksum mismatch");
  return indexed;
}

function addedSignals(totals, signals) {
  if (signals.length) totals.newlyFlagged++;
  const kinds = signals.map(s => s.split(":")[0]);
  if (kinds.some(s => ["handoff", "plan_review", "delivery_review"].includes(s))) totals.newWaiting++;
  const metrics = new Map([["stale", "newStale"], ["blocked", "newBlocked"], ["failed", "newFailed"],
    ["withheld", "newWithheld"], ["rejected", "newRejected"], ["budget_paused", "newPaused"],
    ["over_budget", "newOverBudget"]]);
  for (const kind of kinds) if (metrics.has(kind)) totals[metrics.get(kind)]++;
}

export function compareMissionFleet(baseline, current, options = {}) {
  fields(options, ["expectedHash", "maxAgeMs", "maxCurrentAgeMs", "thresholds"]);
  const { expectedHash, maxAgeMs, thresholds = {} } = options;
  fields(thresholds, limits);
  check(Object.values(thresholds).every(count), "invalid fleet change thresholds");
  const before = verify(baseline), after = verify(current);
  if (options.maxCurrentAgeMs !== undefined) {
    const age = Date.now() - Date.parse(current.generatedAt);
    check(count(options.maxCurrentAgeMs) && age >= 0 && age <= options.maxCurrentAgeMs,
      "current fleet snapshot expired or in the future");
  }
  check(expectedHash === undefined || baseline.hash === expectedHash, "unexpected fleet baseline hash");
  check(baseline.staleAfterMs === current.staleAfterMs, "fleet staleness settings differ");
  const elapsedMs = Date.parse(current.generatedAt) - Date.parse(baseline.generatedAt);
  check(count(elapsedMs), "fleet snapshots out of order");
  check(maxAgeMs === undefined || (count(maxAgeMs) && elapsedMs <= maxAgeMs), "fleet baseline too old");

  const totals = { ...Object.fromEntries(limits.map(k => [k, 0])), matched: 0, recovered: 0, completed: 0 };
  const changes = [], spending = new Map();
  const ids = [...new Set([...before.keys(), ...after.keys()])].sort();
  for (const runId of ids) {
    const old = before.get(runId), next = after.get(runId);
    if (!next) {
      totals.missing++;
      changes.push({ runId, kind: "missing", from: old.phase, to: null, opened: [], cleared: [] });
      continue;
    }
    if (!old) {
      totals.added++;
      addedSignals(totals, next.signals);
      changes.push({ runId, kind: "added", from: null, to: next.phase, opened: [...next.signals], cleared: [] });
      continue;
    }
    totals.matched++;
    check(Date.parse(next.updatedAt) >= Date.parse(old.updatedAt) && next.sessions >= old.sessions &&
      next.retries >= old.retries && next.revisions >= old.revisions, "mission checkpoint moved backwards");
    const opened = next.signals.filter(s => !old.signals.includes(s));
    const cleared = old.signals.filter(s => !next.signals.includes(s));
    addedSignals(totals, opened);
    if (next.phase === "completed" && old.phase !== "completed") totals.completed++;
    if (old.signals.length && !next.signals.length && next.phase === "completed") totals.recovered++;
    const sessions = next.sessions - old.sessions;
    const retries = next.retries - old.retries, revisions = next.revisions - old.revisions;
    totals.newRetries += retries;
    totals.newRevisions += revisions;
    const delta = { sessions, retries, revisions };
    if (old.currency && next.currency) {
      check(old.currency === next.currency, "mission currency changed");
      delta.currency = next.currency;
      delta.spentMicros = next.spentMicros - old.spentMicros;
      const amount = (spending.get(next.currency) ?? 0) + delta.spentMicros;
      check(Number.isSafeInteger(amount), "fleet spending change overflow");
      spending.set(next.currency, amount);
    } else if (old.currency || next.currency) {
      delta.spendUnavailable = true;
    }
    if (opened.length || cleared.length || next.phase !== old.phase || sessions || retries ||
        revisions || delta.spentMicros || delta.spendUnavailable) {
      changes.push({ runId, kind: "changed", from: old.phase, to: next.phase, opened, cleared, delta });
    }
  }
  const violations = limits.filter(k => Object.hasOwn(thresholds, k) && totals[k] > thresholds[k])
    .map(metric => ({ metric, actual: totals[metric], maximum: thresholds[metric] }));
  return {
    baselineHash: baseline.hash, currentHash: current.hash, elapsedMs, totals, changes, violations,
    spending: [...spending].sort(([a], [b]) => compare(a, b)).map(([currency, spentMicros]) => ({ currency, spentMicros })),
  };
}
