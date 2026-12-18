// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { compile, digest } from "./workflow-plan.js";

function fields(value, allowed) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      ![null, Object.prototype].includes(Object.getPrototypeOf(value)) ||
      Object.keys(value).some(key => !allowed.has(key))) {
    throw new TypeError("invalid workflow analysis settings");
  }
}

function settings(plan, options) {
  fields(options, new Set(["durations", "maxElapsed", "maxPeak", "requirePins", "allowTransfers",
    "maxActive", "requireSameUser"]));
  const { maxActive, requireSameUser = false } = options;
  if (maxActive !== undefined && (!Number.isInteger(maxActive) || maxActive < 1 || maxActive > 64)) {
    throw new TypeError("maxActive must be an integer from 1 through 64");
  }
  if (typeof requireSameUser !== "boolean") throw new TypeError("invalid requireSameUser");
  const { durations = {}, maxElapsed, maxPeak, requirePins = false, allowTransfers } = options;
  fields(durations, new Set(plan.steps.map(step => step.id)));
  const times = new Map();
  let total = 0;
  for (const { id } of plan.steps) {
    const time = Object.hasOwn(durations, id) ? durations[id] : 1;
    total += time;
    if (!Number.isSafeInteger(time) || time < 1 || !Number.isSafeInteger(total)) {
      throw new TypeError("expected positive integer durations with a safe total");
    }
    times.set(id, time);
  }
  for (const limit of [maxElapsed, maxPeak]) {
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0)) {
      throw new TypeError("invalid workflow limit");
    }
  }
  if (typeof requirePins !== "boolean") throw new TypeError("invalid requirePins");
  const agents = new Set(plan.steps.map(step => step.agent));
  let allowed;
  if (allowTransfers !== undefined) {
    if (!Array.isArray(allowTransfers)) throw new TypeError("expected agent pairs");
    allowed = new Set();
    for (const pair of allowTransfers) {
      if (!Array.isArray(pair) || pair.length !== 2 || !agents.has(pair[0]) || !agents.has(pair[1])) {
        throw new TypeError("expected a pair of known agents");
      }
      allowed.add(JSON.stringify([pair[0], pair[1]]));
    }
  }
  return { times, allowed, requirePins, maxElapsed, maxPeak, maxActive, requireSameUser };
}

// Ordering dependencies determine earliest finish. Only collected results
// can carry earlier outputs into the next session's input.
function trace(plan, times, allowed, requireSameUser) {
  const userViolations = [];
  const checkedSteps = new Set();
  const byId = new Map(plan.steps.map(step => [step.id, step]));
  const paths = new Map(), origins = new Map(), transfers = [];
  let longest = { duration: 0, path: [] };
  for (const layer of plan.layers) {
    for (const id of layer) {
      const step = byId.get(id);
      let prefix = { duration: 0, path: [] };
      for (const dep of step.needs) {
        if (paths.get(dep).duration > prefix.duration) prefix = paths.get(dep);
      }
      const path = { duration: prefix.duration + times.get(id), path: [...prefix.path, id] };
      paths.set(id, path);
      if (path.duration > longest.duration) longest = path;
      const sources = new Set();
      for (const key of step.collect) {
        sources.add(key);
        for (const ancestor of origins.get(key)) sources.add(ancestor);
      }
      origins.set(id, sources);
      for (const source of sources) {
        const origin = byId.get(source);
        if (requireSameUser) {
          checkedSteps.add(source);
          checkedSteps.add(id);
          if (!origin.user_id || origin.user_id !== step.user_id) {
            userViolations.push({ kind: "user_boundary", source, target: id });
          }
        }
        const from = origin.agent, to = step.agent;
        if (from === to) continue;
        transfers.push({ source, target: id, from, to, direct: step.collect.includes(source),
          allowed: !allowed || allowed.has(JSON.stringify([from, to])) });
      }
    }
  }
  return { criticalPath: longest.path, criticalDuration: longest.duration, transfers,
    userViolations, checkedSteps };
}

// Simulate successful jobs in the runner's priority and declaration order.
// Release simultaneous completions before dispatching the next wave.
function simulate(plan, times) {
  const queue = [...plan.steps].sort((a, b) => b.priority - a.priority);
  const agents = new Map(), ends = new Map(), timeline = [];
  let active = [], elapsed = 0, peak = 0;
  for (const { agent } of plan.steps) {
    const cap = Object.hasOwn(plan.agentLimits, agent) ? plan.agentLimits[agent] : plan.concurrency;
    agents.set(agent, { agent, slots: Math.min(cap, plan.concurrency), work: 0, peak: 0, wait: 0 });
  }
  while (queue.length || active.length) {
    for (const step of [...queue]) {
      if (active.length === plan.concurrency) break;
      const { id, agent, needs } = step;
      if (!needs.every(dep => ends.has(dep) && ends.get(dep) <= elapsed)) continue;
      const stats = agents.get(agent);
      const busy = active.filter(item => item.agent === agent).length;
      if (busy >= stats.slots) continue;
      const ready = Math.max(0, ...needs.map(dep => ends.get(dep)));
      const end = elapsed + times.get(id);
      const item = { id, agent, ready, start: elapsed, end, wait: elapsed - ready };
      timeline.push(item);
      active.push(item);
      ends.set(id, end);
      stats.peak = Math.max(stats.peak, busy + 1);
      stats.work += times.get(id);
      stats.wait += item.wait;
      queue.splice(queue.indexOf(step), 1);
    }
    peak = Math.max(peak, active.length);
    elapsed = Math.min(...active.map(item => item.end));
    active = active.filter(item => item.end > elapsed);
  }
  return { elapsed, peak, timeline, agents: [...agents.values()] };
}

export function analyzeWorkflow(source, options = {}) {
  return evaluatePolicy(compile(source), options).report;
}

// Analyze the exact compiled snapshot that the runner will dispatch.
export function evaluatePolicy(compiled, options) {
  const { times, allowed, requirePins, maxElapsed, maxPeak, maxActive, requireSameUser } =
    settings(compiled, options);
  const concurrency = Math.min(compiled.concurrency, maxActive ?? compiled.concurrency);
  const plan = { ...compiled, concurrency };
  const { userViolations, checkedSteps, ...graph } = trace(plan, times, allowed, requireSameUser);
  const schedule = simulate(plan, times);
  const work = schedule.agents.reduce((sum, agent) => sum + agent.work, 0);
  const lowerBound = Math.max(graph.criticalDuration, Math.ceil(work / plan.concurrency),
    ...schedule.agents.map(agent => Math.ceil(agent.work / agent.slots)));
  const violations = [];
  if (requirePins && !plan.digests) violations.push({ kind: "unpinned" });
  for (const [kind, limit] of [["elapsed", maxElapsed], ["peak", maxPeak]]) {
    if (limit !== undefined && schedule[kind] > limit) violations.push({ kind, limit, actual: schedule[kind] });
  }
  for (const { source, target, allowed } of graph.transfers) {
    if (!allowed) violations.push({ kind: "transfer", source, target });
  }
  violations.push(...userViolations);
  // Normalize defaults and unordered agent pairs before binding a checkpoint.
  const policyHash = digest(["workflow-policy-v1", [...times], allowed ? [...allowed].sort() : null,
    requirePins, maxElapsed, maxPeak, maxActive, requireSameUser]);
  const report = { passed: !violations.length, pinned: !!plan.digests, work, lowerBound,
    ...graph, ...schedule, violations, concurrency, policyHash };
  return { report, checkedSteps, plan };
}
