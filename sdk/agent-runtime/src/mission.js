// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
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

function configure(source) {
  const config = structuredClone(source);
  fields(config, ["objective", "planner", "reviewer", "workers", "maxTasks", "maxSessions",
    "maxRevisions", "concurrency", "user_id", "tasks"]);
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
  if (config.user_id !== undefined) text(config.user_id, 128);
  for (const [key, fallback, min, max] of [
    ["maxTasks", 8, 1, 32], ["maxRevisions", 1, 0, 3], ["concurrency", 4, 1, 16],
    ["maxSessions", 33, 2, 257],
  ]) {
    config[key] = integer(config[key] === undefined ? fallback : config[key], min, max);
  }
  check(config.maxSessions >= (planner ? 1 : 0) + 2 * (1 + config.maxRevisions),
    "session budget cannot cover a single reviewed task");
  return config;
}

function route(config, tasks) {
  check(Array.isArray(tasks) && tasks.length > 0 && tasks.length <= config.maxTasks, "invalid task count");
  const maximum = Number(Boolean(config.planner)) + tasks.length * 2 * (1 + config.maxRevisions);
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
  return { maximum, layers, tasks: steps.map(({ input, ...step }) => ({ ...step, ...input })) };
}

/** Preview fixed tasks or a candidate planner response without starting any sessions. */
export function previewMission(config, candidate) {
  const parsed = configure(config);
  if (parsed.tasks !== undefined && candidate !== undefined) throw new TypeError("fixed plan already supplied");
  return route(parsed, structuredClone(candidate === undefined ? parsed.tasks : candidate));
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
      ["starting", "running", "completed"].includes(job.status) &&
      (job.status === "starting" ? job.sessionId === undefined : uuid.test(job.sessionId)) &&
      (job.status === "completed" ? /^[a-f0-9]{64}$/.test(job.outputHash) : job.outputHash === undefined),
    "invalid mission checkpoint job");
    keys.add(job.id);
  }
  return state;
}

function dispatcher(client, config, state, path, signal, emit) {
  return async function dispatch(role, agent, input, taskId = "", round = 0) {
    signal?.throwIfAborted();
    const id = role + ":" + taskId + ":" + round;
    const hash = digest([agent, input]);
    let job = state.jobs.find(item => item.id === id);
    if (!job) {
      check(state.jobs.length < config.maxSessions, "session budget exhausted");
      job = { id, agent, hash, status: "starting" };
      state.jobs.push(job);
      save(path, state);
    }
    check(job.agent === agent && job.hash === hash, "mission request changed");
    const request_id = "mission:" + state.runId + ":" + id;
    const request = { agent, input, request_id };
    if (config.user_id !== undefined) request.user_id = config.user_id;
    const info = { role, agent, taskId, round };
    emit({ ...info, event: job.sessionId ? "reconnecting" : "starting" });
    signal?.throwIfAborted();
    const session = job.sessionId ? await client.sessions.get(job.sessionId) : await client.sessions.create(request);
    check(typeof session.id === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(session.id) &&
      (!job.sessionId || job.sessionId === session.id) && session.agent === agent &&
      session.request_id === request_id && session.parent_session_id == null && isDeepStrictEqual(session.input, input) &&
      (config.user_id === undefined || session.user_id === config.user_id), "unexpected mission session");
    if (!job.sessionId) {
      job.sessionId = session.id;
      job.status = "running";
      save(path, state);
    }
    signal?.throwIfAborted();
    const output = await session.result({ signal });
    signal?.throwIfAborted();
    check(output != null && Buffer.byteLength(JSON.stringify(output)) <= 65536, "missing or oversized mission result");
    const outputHash = digest(output);
    check(!job.outputHash || job.outputHash === outputHash, "retained mission result changed");
    job.outputHash = outputHash;
    job.status = "completed";
    save(path, state);
    emit({ ...info, event: "completed", sessionId: session.id });
    return output;
  };
}

async function executeTask(task, config, results, dispatch, emit) {
  const { id, agent, capability, instruction } = task;
  const blockedBy = task.needs.filter(key => results.get(key).status !== "accepted");
  if (blockedBy.length) {
    emit({ event: "blocked", taskId: id });
    return { id, status: "blocked", blockedBy };
  }
  const dependencies = Object.fromEntries(task.collect.map(key => [key, results.get(key).value]));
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

// Drain outstanding tasks before unlocking the checkpoint, including on errors.
async function runLayer(queue, config, run, controller) {
  const slots = new Map(config.workers.map(worker => [worker.agent, worker.slots]));
  const active = new Set();
  queue.sort((a, b) => b.priority - a.priority);
  while (queue.length || active.size) {
    while (!controller.signal.aborted && active.size < config.concurrency) {
      const next = queue.findIndex(task => slots.get(task.agent) > 0);
      if (next < 0) break;
      const [task] = queue.splice(next, 1);
      slots.set(task.agent, slots.get(task.agent) - 1);
      const work = run(task).catch(error => controller.abort(error)).finally(() => {
        active.delete(work);
        slots.set(task.agent, slots.get(task.agent) + 1);
      });
      active.add(work);
    }
    if (!active.size) break;
    await Promise.race(active);
  }
  controller.signal.throwIfAborted();
}

export async function runMission(client, source, { checkpoint, resume = false, approve, onProgress, signal }) {
  const config = configure(source);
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
    const state = openCheckpoint(path, resume, digest([client.baseUrl, config]), config.maxSessions);
    monitor = monitorMission(state, path, config);
    const emit = event => {
      monitor.event(event);
      onProgress?.({ ...event, runId: state.runId, sessions: state.jobs.length });
    };
    const dispatch = dispatcher(client, config, state, path, controller.signal, emit);
    let plan = fixed;
    if (!plan) {
      const capabilities = [...new Set(config.workers.flatMap(worker => worker.capabilities))];
      const maxTasks = Math.min(config.maxTasks, Math.floor((config.maxSessions - 1) / (2 * (1 + config.maxRevisions))));
      const response = await dispatch("planner", config.planner, { objective: config.objective, capabilities, maxTasks });
      fields(response, ["tasks"]);
      plan = route(config, response.tasks);
    }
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
    const results = new Map();
    const run = async task => {
      results.set(task.id, await executeTask(task, config, results, dispatch, emit));
    };
    for (const layer of plan.layers) {
      await runLayer(plan.tasks.filter(task => layer.includes(task.id)), config, run, controller);
    }
    const tasks = plan.tasks.map(task => results.get(task.id));
    const status = tasks.every(task => task.status === "accepted") ? "completed" : "needs_review";
    monitor.phase("delivery_review");
    if (!await consent({ phase: "delivery", objective: config.objective, status, tasks })) return finish("declined");
    return finish(status, tasks);
  } catch (error) {
    monitor?.phase("interrupted");
    throw error;
  } finally {
    signal?.removeEventListener("abort", stop);
    release();
  }
}
