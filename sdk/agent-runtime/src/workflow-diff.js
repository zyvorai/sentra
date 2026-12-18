// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { isDeepStrictEqual } from "node:util";
import { compile } from "./workflow-plan.js";
import { evaluatePolicy } from "./workflow-analysis.js";

const metrics = new Set(["added", "removed", "modified", "affected", "lostPins",
  "changedPins", "newTransfers", "newUserBoundaries", "extraElapsed", "extraPeak"]);
const stepFields = ["agent", "input", "user_id", "ttl_seconds", "start_policy",
  "priority", "needs", "collect"];

function validate(options, names) {
  const object = value => value && typeof value === "object" && !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value));
  if (!object(options) || Object.keys(options).some(key => !["durations", "limits"].includes(key))) {
    throw new TypeError("invalid workflow comparison options");
  }
  const { durations = {}, limits = {} } = options;
  if (!object(durations) || Object.entries(durations).some(([id, value]) =>
    !names.has(id) || !Number.isSafeInteger(value) || value < 1)) {
    throw new TypeError("expected positive integer durations for known steps");
  }
  if (!object(limits) || Object.entries(limits).some(([key, value]) =>
    !metrics.has(key) || !Number.isSafeInteger(value) || value < 0)) {
    throw new TypeError("invalid workflow comparison limits");
  }
  return { durations, limits };
}

function inspect(plan, durations) {
  const times = Object.fromEntries(plan.steps.filter(step => Object.hasOwn(durations, step.id))
    .map(step => [step.id, durations[step.id]]));
  const { report } = evaluatePolicy(plan, { durations: times, requireSameUser: true });
  const { elapsed, peak, work, criticalPath, criticalDuration, concurrency } = report;
  return {
    schedule: { elapsed, peak, work, criticalPath, criticalDuration, concurrency },
    steps: new Map(plan.steps.map(step => [step.id, step])),
    transfers: report.transfers.map(({ source, target, from, to, direct }) =>
      ({ source, target, from, to, direct })),
    boundaries: report.violations.map(({ source, target }) => ({ source, target })),
  };
}

function difference(left, right) {
  const seen = new Set(right.map(item => JSON.stringify(item)));
  return left.filter(item => !seen.has(JSON.stringify(item)));
}

function pinChanges(before, after) {
  const agents = new Set([...before.steps, ...after.steps].map(step => step.agent));
  const pins = [], capacities = [];
  for (const agent of agents) {
    const present = plan => plan.steps.some(step => step.agent === agent);
    const cap = plan => present(plan) ? Math.min(plan.concurrency,
      Object.hasOwn(plan.agentLimits, agent) ? plan.agentLimits[agent] : plan.concurrency) : null;
    const from = cap(before), to = cap(after);
    if (from !== to) capacities.push({ agent, from, to });
    if (to === null) continue;
    // Count every candidate agent losing coverage, including replacements.
    if (before.digests && !after.digests) pins.push({ agent, change: "lost" });
    else if (after.digests && (!before.digests || from === null)) pins.push({ agent, change: "added" });
    else if (before.digests?.[agent] !== after.digests?.[agent]) pins.push({ agent, change: "changed" });
  }
  return { pins, capacities };
}

// Keep all direct causes at joins. Ordering dependencies can change eligibility
// even when no result is forwarded.
function impact(plan, steps, changed) {
  const causes = new Map();
  for (const layer of plan.layers) {
    for (const id of layer) {
      const roots = new Set(changed.has(id) ? [id] : []);
      for (const dep of steps.get(id).needs) {
        for (const root of causes.get(dep)) roots.add(root);
      }
      causes.set(id, roots);
    }
  }
  return plan.steps.filter(step => causes.get(step.id).size)
    .map(({ id }) => ({ id, causes: [...causes.get(id)] }));
}

export function compareWorkflows(baseline, candidate, options = {}) {
  const before = compile(baseline), after = compile(candidate);
  const names = new Set([...before.steps, ...after.steps].map(step => step.id));
  const { durations, limits } = validate(options, names);
  const a = inspect(before, durations), b = inspect(after, durations);
  const { pins, capacities } = pinChanges(before, after);
  const added = after.steps.filter(step => !a.steps.has(step.id)).map(step => step.id);
  const removed = before.steps.filter(step => !b.steps.has(step.id)).map(step => step.id);
  // Compare relative positions only among surviving steps.
  const oldOrder = [...a.steps.keys()].filter(id => b.steps.has(id));
  const newOrder = [...b.steps.keys()].filter(id => a.steps.has(id));
  const modified = [];
  for (const id of newOrder) {
    const left = a.steps.get(id), right = b.steps.get(id);
    const fields = stepFields.filter(key => !isDeepStrictEqual(left[key], right[key]));
    if (oldOrder.indexOf(id) !== newOrder.indexOf(id)) fields.push("order");
    if (before.digests?.[left.agent] !== after.digests?.[right.agent]) fields.push("deployment");
    if (capacities.some(row => row.agent === right.agent)) fields.push("capacity");
    if (fields.length) modified.push({ id, fields });
  }
  const affected = impact(after, b.steps, new Set([...added, ...modified.map(row => row.id)]));
  const newTransfers = difference(b.transfers, a.transfers);
  const newUserBoundaries = difference(b.boundaries, a.boundaries);
  const totals = {
    added: added.length, removed: removed.length, modified: modified.length, affected: affected.length,
    lostPins: pins.filter(row => row.change === "lost").length,
    changedPins: pins.filter(row => row.change === "changed").length,
    newTransfers: newTransfers.length, newUserBoundaries: newUserBoundaries.length,
    extraElapsed: Math.max(0, b.schedule.elapsed - a.schedule.elapsed),
    extraPeak: Math.max(0, b.schedule.peak - a.schedule.peak),
  };
  const violations = [...metrics].filter(key => Object.hasOwn(limits, key) && totals[key] > limits[key])
    .map(metric => ({ metric, actual: totals[metric], maximum: limits[metric] }));
  return { passed: !violations.length, totals, violations, added, removed, modified, affected,
    before: a.schedule, after: b.schedule, pinnedBefore: !!before.digests, pinnedAfter: !!after.digests,
    pins, capacities, newTransfers, removedTransfers: difference(a.transfers, b.transfers),
    newUserBoundaries, clearedUserBoundaries: difference(a.boundaries, b.boundaries) };
}
