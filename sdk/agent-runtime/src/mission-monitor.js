// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { fundingHistory } from "./mission-funding.js";
import { policies } from "./mission-schedule.js";
import { readState, save } from "./workflow-store.js";

const phases = ["planning", "plan_review", "running", "delivery_review", "completed",
  "needs_review", "declined", "interrupted", "budget_paused", "funded"];
const states = ["queued", "awaiting_handoff", "withheld", "working", "reviewing", "revising", "retrying", "failed", "accepted", "rejected", "blocked"];
const identifier = /^[a-zA-Z0-9_-]{1,64}$/;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

// Always rebuild from the validated plan and replayed results. This projection
// never authorizes execution, supplies task input or bypasses an approval.
export function monitorMission(state, path, config) {
  const view = {
    phase: "planning", schedule: config.schedule ?? "layered", limit: config.maxSessions, maximum: null,
    reviewer: config.reviewer, tasks: [],
  };
  state.monitor = view;
  const persist = () => {
    view.updatedAt = new Date().toISOString();
    save(path, state);
  };
  persist();
  return {
    plan(plan) {
      view.maximum = plan.maximum;
      const flows = new Map(plan.handoffs?.map(flow => [flow.taskId, flow]));
      view.tasks = plan.tasks.map(({ id, agent, capability, needs, collect }) => ({
        id, agent, capability, needs, collect, layer: plan.layers.findIndex(layer => layer.includes(id)) + 1,
        status: "queued", rounds: 0,
        ...(flows.has(id) && { origins: flows.get(id).origins, review: flows.get(id).review }),
      }));
      view.phase = "plan_review";
      persist();
    },
    spend(summary) {
      view.spend = summary;
      persist();
    },
    phase(phase) {
      view.phase = phase;
      persist();
    },
    event({ event, taskId, role, round }) {
      if (!taskId || event === "completed") return;
      const task = view.tasks.find(item => item.id === taskId);
      if (event === "starting" || event === "reconnecting") {
        task.status = role === "worker" ? "working" : "reviewing";
      } else {
        task.status = event;
      }
      if (round !== undefined) task.rounds = round + 1;
      persist();
    },
  };
}

function requireValue(condition) {
  if (!condition) throw new Error("invalid mission dashboard data");
}

function valid(value, pattern = identifier) {
  requireValue(typeof value === "string" && pattern.test(value));
  return value;
}

function number(value, low, high) {
  requireValue(Number.isSafeInteger(value) && value >= low && value <= high);
  return value;
}

function links(values) {
  requireValue(Array.isArray(values) && values.length <= 32 && new Set(values).size === values.length);
  return values.map(id => valid(id));
}

export function missionSnapshot(checkpoint) {
  const state = readState(checkpoint);
  const view = state.monitor;
  if (state.kind !== "mission" || !view) throw new Error("mission monitor unavailable, resume with a current SDK");
  requireValue(phases.includes(view.phase) && Array.isArray(view.tasks) && view.tasks.length <= 32);
  requireValue(typeof view.updatedAt === "string" && Number.isFinite(Date.parse(view.updatedAt)));
  const schedule = view.schedule ?? "layered";
  requireValue(policies.includes(schedule));
  let spend;
  if (view.spend !== undefined) {
    const { currency, limitMicros, reserveMicros, spentMicros, reservedMicros, reason } = view.spend;
    requireValue([null, "limit_reached", "insufficient_reserve", "incomplete_audit", "cost_overflow"].includes(reason));
    spend = { currency: valid(currency, /^[A-Z]{3}$/), reason,
      limitMicros: number(limitMicros, 1, Number.MAX_SAFE_INTEGER),
      reserveMicros: number(reserveMicros, 1, limitMicros),
      spentMicros: number(spentMicros, 0, Number.MAX_SAFE_INTEGER),
      reservedMicros: number(reservedMicros, 0, Number.MAX_SAFE_INTEGER) };
  }
  const limit = number(view.limit, 2, 257);
  const maximum = view.maximum === null ? null : number(view.maximum, 2, limit);
  requireValue(state.jobs.length <= (maximum ?? limit));
  const counts = Object.fromEntries(states.map(status => [status, 0]));
  const tasks = view.tasks.map(task => {
    requireValue(states.includes(task.status));
    counts[task.status]++;
    return {
      id: valid(task.id), agent: valid(task.agent), capability: valid(task.capability),
      layer: number(task.layer, 1, 32), needs: links(task.needs), collect: links(task.collect),
      ...(task.origins !== undefined && { origins: links(task.origins), review: links(task.review) }),
      rounds: number(task.rounds, 0, 4), status: task.status, blockedBy: [],
    };
  });
  const byId = new Map(tasks.map(task => [task.id, task]));
  requireValue(byId.size === tasks.length);
  for (const task of tasks) {
    requireValue(task.needs.every(id => byId.get(id)?.layer < task.layer));
    requireValue(task.collect.every(id => task.needs.includes(id)));
    if (task.origins) {
      requireValue(task.origins.every(id => byId.get(id)?.layer < task.layer));
      requireValue(task.review.every(id => task.origins.includes(id)));
    }
    task.blockedBy = task.needs.filter(id => ["rejected", "failed", "blocked", "withheld"].includes(byId.get(id).status));
  }
  const sessions = state.jobs.map(job => {
    const [role, taskId, round, attempt = "0"] = valid(job.id, /^(?:planner::0|(?:worker|reviewer):[a-zA-Z0-9_-]{1,64}:[0-3](?::[1-3])?)$/).split(":");
    requireValue(["starting", "running", "completed", "failed", "expired", "cancelled"].includes(job.status));
    return {
      role, taskId, attempt: Number(attempt) + 1, round: Number(round) + 1, agent: valid(job.agent), status: job.status,
      sessionId: job.status === "starting" ? null : valid(job.sessionId, uuid),
    };
  });
  return {
    ...(spend && { spend, funding: fundingHistory(state, spend.limitMicros) }),
    runId: valid(state.runId, uuid), schedule, phase: view.phase, updatedAt: new Date(view.updatedAt).toISOString(),
    reviewer: valid(view.reviewer), limit, maximum, sessions, tasks, counts,
    remaining: limit - sessions.length,
    retries: sessions.filter(s => s.attempt > 1).length,
    revisions: sessions.filter(s => s.role === "worker" && s.round > 1 && s.attempt === 1).length,
  };
}
