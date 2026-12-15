// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { capacityReport, policies, scheduleMission } from "./mission-schedule.js";
import { collectMissionUsage, inputDigest } from "./mission-usage.js";
import { missionBudget, MissionBudgetError, validateSpend } from "./mission-budget.js";
import { reviewFunding } from "./mission-funding.js";
import { handoffGate, planHandoffs, validateHandoffs } from "./mission-handoffs.js";
import { inspectDeployments, MissionReadinessError, validateReadiness, verifyDeployment } from "./mission-preflight.js";
import { monitorMission } from "./mission-monitor.js";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { lstatSync } from "node:fs";
import { resolve } from "node:path";
import { compile, digest } from "./workflow-plan.js";
import { lock, readState, save } from "./workflow-store.js";

function check(condition, message) {
  if (!condition) throw new TypeError(message);
}

function fields(value, allowed) {
  check(value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).every(key => allowed.includes(key)), "unexpected mission fields");
}

function text(value, max) {
  check(typeof value === "string" && value.trim() && value.length <= max, "invalid mission text");
  return value;
}

function name(value) {
  check(/^[a-z0-9][a-z0-9-]*$/.test(text(value, 40)), "invalid deployment or capability");
  return value;
}

function integer(value, min, max) {
  check(Number.isSafeInteger(value) && value >= min && value <= max, "invalid mission limit");
  return value;
}

function sessionsPerTask(config) {
  return 2 * (1 + config.maxRevisions) * (1 + (config.maxRetries ?? 0));
}

function configure(source) {
  const config = structuredClone(source);
  fields(config, ["objective", "planner", "reviewer", "workers", "maxTasks", "maxSessions",
    "maxRevisions", "concurrency", "user_id", "tasks", "schedule", "durations", "maxRetries", "failurePolicy", "spend", "handoffs", "readiness"]);
  const { planner, reviewer, workers, tasks } = config;
  text(config.objective, 4000);
  name(reviewer);
  check((tasks === undefined) !== (planner === undefined), "provide a planner or a fixed task list");
  if (planner !== undefined) name(planner);
  check(planner !== reviewer, "planner and reviewer must differ");
  check(Array.isArray(workers) && workers.length > 0 && workers.length <= 32, "expected 1–32 workers");
  const used = new Set([planner, reviewer]);
  for (const worker of workers) {
    fields(worker, ["agent", "capabilities", "slots"]);
    check(!used.has(name(worker.agent)), "use separate deployments for each role");
    used.add(worker.agent);
    const caps = worker.capabilities;
    check(Array.isArray(caps) && caps.length && caps.length <= 32 &&
      new Set(caps.map(name)).size === caps.length, "expected distinct capabilities");
    worker.slots = integer(worker.slots === undefined ? 1 : worker.slots, 1, 16);
  }
  // Leave omitted options absent so older checkpoint fingerprints still match.
  validateHandoffs(config.handoffs, workers);
  validateReadiness(config);
  if (config.spend !== undefined) validateSpend(config.spend);
  if (config.maxRetries !== undefined) integer(config.maxRetries, 0, 3);
  if (config.failurePolicy !== undefined) {
    check(["stop", "isolate"].includes(config.failurePolicy), "invalid mission failure policy");
  }
  if (config.schedule !== undefined) check(policies.includes(config.schedule), "invalid mission schedule");
  if (config.durations !== undefined) {
    fields(config.durations, workers.flatMap(worker => worker.capabilities));
    for (const duration of Object.values(config.durations)) integer(duration, 1, 86400);
  }
  if (config.user_id !== undefined) text(config.user_id, 128);
  for (const [key, fallback, min, max] of [
    ["maxTasks", 8, 1, 32], ["maxRevisions", 1, 0, 3], ["concurrency", 4, 1, 16],
    ["maxSessions", 33, 2, 257],
  ]) {
    config[key] = integer(config[key] === undefined ? fallback : config[key], min, max);
  }
  check(config.maxSessions >= (planner ? 1 : 0) + sessionsPerTask(config),
    "session budget cannot cover a single reviewed task");
  return config;
}

function route(config, tasks) {
  check(Array.isArray(tasks) && tasks.length > 0 && tasks.length <= config.maxTasks, "invalid task count");
  const maximum = Number(Boolean(config.planner)) + tasks.length * sessionsPerTask(config);
  check(maximum <= config.maxSessions, "plan exceeds session budget");
  const assigned = new Map(config.workers.map(worker => [worker.agent, 0]));
  const steps = Array.from(tasks, task => {
    fields(task, ["id", "capability", "instruction", "needs", "collect", "priority"]);
    const { id, capability, instruction, needs = [], collect = [], priority = 0 } = task;
    name(capability);
    text(instruction, 1500);
    check(Array.isArray(collect) && collect.length <= 8, "collect at most eight inputs");
    const eligible = config.workers.filter(worker => worker.capabilities.includes(capability));
    check(eligible.length, "no eligible worker for " + capability);
    const load = worker => assigned.get(worker.agent) / worker.slots;
    const chosen = eligible.reduce((a, b) => load(a) <= load(b) ? a : b);
    assigned.set(chosen.agent, assigned.get(chosen.agent) + 1);
    return { id, agent: chosen.agent, input: { capability, instruction }, needs, collect, priority };
  });
  const { layers } = compile({ steps, concurrency: config.concurrency });
  const routed = steps.map(({ input, ...step }) => ({ ...step, ...input }));
  return { maximum, layers,
    ...(config.handoffs !== undefined && { handoffs: planHandoffs(config.handoffs, routed, layers) }),
    ...(config.spend && { spend: { limitMicros: config.spend.limitMicros,
      reserveMicros: config.spend.reserveMicros, currency: config.spend.priceFile.currency } }),
    schedule: config.schedule ?? "layered",
    maxRetries: config.maxRetries ?? 0, failurePolicy: config.failurePolicy ?? "stop",
    tasks: routed };
}

/** Preview fixed tasks or a candidate planner response without starting any sessions. */
function candidatePlan(parsed, candidate) {
  if (parsed.tasks !== undefined && candidate !== undefined) throw new TypeError("fixed plan already supplied");
  return route(parsed, structuredClone(candidate === undefined ? parsed.tasks : candidate));
}

export function previewMission(config, candidate) {
  return candidatePlan(configure(config), candidate);
}

export async function preflightMission(client, source, { signal } = {}) {
  const config = configure(source);
  const fixed = config.tasks === undefined ? null : route(config, config.tasks);
  return inspectDeployments(client, config, fixed, signal);
}

export function analyzeMission(config, candidate) {
  const parsed = configure(config);
  return capacityReport(candidatePlan(parsed, candidate), parsed);
}

function openCheckpoint(path, resume, fingerprint, cap) {
  if (!resume) {
    if (lstatSync(path, { throwIfNoEntry: false })) throw new Error("checkpoint exists, use resume");
    const state = { version: 1, kind: "mission", runId: randomUUID(), fingerprint, jobs: [] };
    save(path, state);
    return state;
  }
  const state = readState(path);
  const keys = new Set();
  const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
  check(state.kind === "mission" && uuid.test(state.runId) && state.fingerprint === fingerprint &&
    state.jobs.length <= cap, "mission checkpoint mismatch");
  for (const job of state.jobs) {
    check(typeof job.id === "string" && !keys.has(job.id) && /^[a-f0-9]{64}$/.test(job.hash) &&
      ["starting", "running", "completed", ...failures].includes(job.status) &&
      (job.status === "starting" ? job.sessionId === undefined : uuid.test(job.sessionId)) &&
      (job.status === "completed" ? /^[a-f0-9]{64}$/.test(job.outputHash) : job.outputHash === undefined),
    "invalid mission checkpoint job");
    keys.add(job.id);
  }
  return state;
}

export async function reviewMissionFunding(client, current, proposed, { checkpoint, approve, signal }) {
  signal?.throwIfAborted();
  const config = configure(current);
  const next = configure(proposed);
  check(typeof checkpoint === "string" && checkpoint.trim() && typeof client.baseUrl === "string" && client.baseUrl &&
    (approve === undefined || typeof approve === "function"), "invalid mission funding options");
  check(config.spend && next.spend && next.spend.limitMicros > config.spend.limitMicros,
    "expected a higher mission spending limit");
  const expected = structuredClone(config);
  expected.spend.limitMicros = next.spend.limitMicros;
  check(isDeepStrictEqual(next, expected) && digest(next) === digest(expected),
    "only spend.limitMicros may change");
  const path = resolve(checkpoint);
  const release = approve ? lock(path) : null;
  try {
    const state = openCheckpoint(path, true, digest([client.baseUrl, config]), config.maxSessions);
    return await reviewFunding(client, state, path, config, next.spend.limitMicros,
      digest([client.baseUrl, next]), approve, signal);
  } finally {
    release?.();
  }
}

export async function missionUsage(client, source, settings) {
  const config = configure(source);
  const state = openCheckpoint(resolve(settings.checkpoint), true, digest([client.baseUrl, config]), config.maxSessions);
  return collectMissionUsage(client, state, config, {
    ...settings, priceFile: settings.priceFile ?? config.spend?.priceFile,
  });
}

const failures = ["failed", "expired", "cancelled"];

class TerminalFailure extends Error {
  constructor(role, reason, round, attempt) {
    super("mission " + role + " session " + reason);
    Object.assign(this, { role, reason, round, attempt });
  }
}

function dispatcher(client, config, state, path, signal, emit, admit) {
  async function start(id, role, agent, input, taskId, round, attempt) {
    signal?.throwIfAborted();
    const hash = digest([agent, input]);
    let job = state.jobs.find(item => item.id === id);
    if (config.readiness && !config.readiness.verifiedStart && !job?.sessionId) {
      await verifyDeployment(client, agent, state.deployments[agent], signal);
    }
    if (!job) {
      check(state.jobs.length < config.maxSessions, "session budget exhausted");
      job = { id, agent, hash, inputDigest: inputDigest(input), status: "starting" };
      state.jobs.push(job);
      save(path, state);
    }
    check(job.agent === agent && job.hash === hash, "mission request changed");
    const request_id = "mission:" + state.runId + ":" + id;
    const request = { agent, input, request_id };
    if (config.readiness) request.start_policy = config.readiness.startPolicy ?? "prefer-warm";
    if (config.user_id !== undefined) request.user_id = config.user_id;
    const info = { role, agent, taskId, round, attempt };
    emit({ ...info, event: job.sessionId ? "reconnecting" : "starting" });
    signal?.throwIfAborted();
    let session;
    if (job.sessionId) session = await client.sessions.get(job.sessionId);
    else if (config.readiness?.verifiedStart) {
      session = await client.sessions.createVerified(request, state.deployments[agent]);
    } else session = await client.sessions.create(request);
    const verify = session => check(typeof session.id === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(session.id) &&
      (!config.readiness || (session.agent_version === state.deployments[agent].slice(0, 12) &&
        session.start_policy === request.start_policy &&
        (request.start_policy !== "require-warm" || session.start_mode === "warm") &&
        (request.start_policy !== "cold-only" || session.start_mode === "cold"))) &&
      (!job.sessionId || job.sessionId === session.id) && session.agent === agent &&
      session.request_id === request_id && session.parent_session_id == null && isDeepStrictEqual(session.input, input) &&
      (config.user_id === undefined || session.user_id === config.user_id), "unexpected mission session");
    verify(session);
    if (!job.sessionId) {
      job.sessionId = session.id;
      job.status = "running";
      save(path, state);
    }
    signal?.throwIfAborted();
    // Never infer a remote failure from an exception message or a broken
    // stream. Confirm the exact retained request before replacing it.
    if (failures.includes(job.status)) {
      check(job.status === session.status, "retained mission failure changed");
      throw new TerminalFailure(role, job.status, round, attempt);
    }
    let output;
    try {
      output = await session.result({ signal });
    } catch (error) {
      signal.throwIfAborted();
      if (!taskId || job.outputHash || (!config.spend && !config.maxRetries && config.failurePolicy !== "isolate")) throw error;
      const latest = await client.sessions.get(job.sessionId);
      signal.throwIfAborted();
      verify(latest);
      if (!failures.includes(latest.status)) throw error;
      job.status = latest.status;
      save(path, state);
      throw new TerminalFailure(role, job.status, round, attempt);
    }
    signal?.throwIfAborted();
    check(output != null && Buffer.byteLength(JSON.stringify(output)) <= 65536, "missing or oversized mission result");
    const outputHash = digest(output);
    check(!job.outputHash || job.outputHash === outputHash, "retained mission result changed");
    job.outputHash = outputHash;
    job.status = "completed";
    save(path, state);
    emit({ ...info, event: "completed", sessionId: session.id });
    return output;
  }

  return async function dispatch(role, agent, input, taskId = "", round = 0) {
    for (let attempt = 0; ; attempt++) {
      try {
        const id = role + ":" + taskId + ":" + round + (attempt ? ":" + attempt : "");
        const execute = () => start(id, role, agent, input, taskId, round, attempt);
        return await (admit ? admit(id, execute) : execute());
      } catch (error) {
        if (!(error instanceof TerminalFailure) || !taskId || error.reason !== "failed" ||
            attempt >= (config.maxRetries ?? 0)) throw error;
        emit({ event: "retrying", role, agent, taskId, round, attempt: attempt + 1 });
      }
    }
  };
}

async function executeTask(task, config, results, dispatch, emit, gate) {
  const { id, agent, capability, instruction } = task;
  const blockedBy = task.needs.filter(key => results.get(key).status !== "accepted");
  if (blockedBy.length) {
    emit({ event: "blocked", taskId: id });
    return { id, status: "blocked", blockedBy };
  }
  const dependencies = Object.fromEntries(task.collect.map(key => [key, results.get(key).value]));
  if (gate && !await gate(task, dependencies)) {
    emit({ event: "withheld", taskId: id });
    return { id, status: "withheld" };
  }
  const base = { objective: config.objective, taskId: id, instruction, capability, dependencies };
  let revision;
  for (let round = 0; round <= config.maxRevisions; round++) {
    const input = revision ? { ...base, revision } : base;
    const value = text(await dispatch("worker", agent, input, id, round), 6000);
    const verdict = await dispatch("reviewer", config.reviewer, { ...base, candidate: value }, id, round);
    fields(verdict, ["passed", "feedback"]);
    check(typeof verdict.passed === "boolean", "invalid review verdict");
    if (verdict.passed) {
      emit({ event: "accepted", taskId: id, round });
      return { id, status: "accepted", rounds: round + 1, value };
    }
    const feedback = text(verdict.feedback, 1500);
    if (round === config.maxRevisions) {
      emit({ event: "rejected", taskId: id, round });
      return { id, status: "rejected", rounds: round + 1, feedback };
    }
    revision = { previous: value, feedback };
    emit({ event: "revising", taskId: id, round });
  }
}

export async function runMission(client, source, { checkpoint, resume = false, approve, approveHandoff, onProgress, signal }) {
  const config = configure(source);
  if (config.readiness?.verifiedStart) {
    check(typeof client.sessions.createVerified === "function", "verified session client required");
  }
  if (config.handoffs?.some(rule => rule.action === "review")) {
    check(typeof approveHandoff === "function", "expected a handoff approval callback");
  }
  check(typeof approve === "function" && (onProgress === undefined || typeof onProgress === "function"),
    "expected a decision callback and optional progress listener");
  check(typeof resume === "boolean" && typeof checkpoint === "string" && checkpoint.trim() &&
    typeof client.baseUrl === "string" && client.baseUrl, "invalid mission checkpoint or endpoint");
  const controller = new AbortController();
  const stop = () => controller.abort(signal.reason);
  signal?.throwIfAborted();
  const path = resolve(checkpoint);
  const release = lock(path);
  let monitor;
  try {
    signal?.addEventListener("abort", stop, { once: true });
    const fixed = config.tasks === undefined ? null : route(config, config.tasks);
    const readiness = config.readiness ? await inspectDeployments(client, config, fixed, controller.signal) : null;
    controller.signal.throwIfAborted();
    if (readiness && !readiness.ready) throw new MissionReadinessError(readiness);
    const state = openCheckpoint(path, resume, digest([client.baseUrl, config]), config.maxSessions);
    if (readiness) {
      const deployments = Object.fromEntries(readiness.deployments.map(row => [row.agent, row.digest]));
      if (resume) check(isDeepStrictEqual(state.deployments, deployments), "mission deployment changed on resume");
      state.deployments = deployments;
      save(path, state);
    }
    monitor = monitorMission(state, path, config);
    const emit = event => {
      monitor.event(event);
      onProgress?.({ ...event, runId: state.runId, sessions: state.jobs.length });
    };
    const admit = config.spend ? await missionBudget(client, config, state, controller.signal, monitor) : null;
    const dispatch = dispatcher(client, config, state, path, controller.signal, emit, admit);
    let plan = fixed;
    if (!plan) {
      const capabilities = [...new Set(config.workers.flatMap(worker => worker.capabilities))];
      const maxTasks = Math.min(config.maxTasks, Math.floor((config.maxSessions - 1) / sessionsPerTask(config)));
      const response = await dispatch("planner", config.planner, { objective: config.objective, capabilities, maxTasks });
      fields(response, ["tasks"]);
      plan = route(config, response.tasks);
    }
    if (readiness) plan.readiness = readiness;
    monitor.plan(plan);
    const finish = (status, tasks = []) => {
      monitor.phase(status);
      return { status, runId: state.runId, sessions: state.jobs.length, maximum: plan.maximum, tasks };
    };
    const consent = async request => {
      controller.signal.throwIfAborted();
      const allowed = await approve(structuredClone(request));
      controller.signal.throwIfAborted();
      return allowed === true;
    };
    if (!await consent({ phase: "plan", objective: config.objective, reviewer: config.reviewer, plan })) {
      return finish("declined");
    }
    monitor.phase("running");
    const gate = plan.handoffs?.some(item => item.review.length)
      ? handoffGate(plan, config, state.runId, approveHandoff, emit, controller.signal) : null;
    const results = new Map();
    const run = async task => {
      try {
        results.set(task.id, await executeTask(task, config, results, dispatch, emit, gate));
      } catch (error) {
        if (!(error instanceof TerminalFailure)) throw error;
        const { role, reason, round, attempt } = error;
        emit({ event: "failed", taskId: task.id, role, reason, round, attempt });
        if (config.failurePolicy !== "isolate") throw error;
        results.set(task.id, { id: task.id, status: "failed", role, reason,
          rounds: round + 1, attempts: attempt + 1 });
      }
    };
    await scheduleMission(plan, config, run, controller);
    const tasks = plan.tasks.map(task => results.get(task.id));
    const status = tasks.every(task => task.status === "accepted") ? "completed" : "needs_review";
    monitor.phase("delivery_review");
    if (!await consent({ phase: "delivery", objective: config.objective, status, tasks })) return finish("declined");
    return finish(status, tasks);
  } catch (error) {
    monitor?.phase(error instanceof MissionBudgetError ? "budget_paused" : "interrupted");
    throw error;
  } finally {
    signal?.removeEventListener("abort", stop);
    release();
  }
}
