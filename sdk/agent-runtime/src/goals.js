// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { pause } from "./eval-review.js";

const root = "/v1/goals";

function id(value) {
  if (typeof value !== "string" || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value)) {
    throw new TypeError("expected a UUID");
  }
  return value.toLowerCase();
}

function text(value, name) {
  if (typeof value !== "string" || !value.trim()) throw new TypeError(name + " must be nonempty");
  return value;
}

function fields(obj, allowed) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw new TypeError("expected an object");
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) throw new TypeError("unknown field " + key);
  }
}

function controls({ autorun, max_attempts }) {
  const body = {};
  if (autorun !== undefined) {
    if (typeof autorun !== "boolean") throw new TypeError("autorun must be boolean");
    body.autorun = autorun;
  }
  if (max_attempts !== undefined) {
    if (!Number.isInteger(max_attempts) || max_attempts < 1 || max_attempts > 10) {
      throw new RangeError("max_attempts must be 1 to 10");
    }
    body.max_attempts = max_attempts;
  }
  return body;
}

function step(value) {
  fields(value, ["title", "input", "detail", "requires_approval", "approval_reason"]);
  text(value.title, "step title");
  if (value.requires_approval !== undefined && typeof value.requires_approval !== "boolean") {
    throw new TypeError("requires_approval must be boolean");
  }
  if (value.approval_reason !== undefined && [...text(value.approval_reason, "approval_reason")].length > 240) {
    throw new RangeError("approval_reason exceeds 240 characters");
  }
  if (value.input !== undefined && new TextEncoder().encode(JSON.stringify(value.input)).length > 16384) {
    throw new RangeError("step input exceeds 16 KiB");
  }
  return value;
}

export function goalProgress(goal) {
  const counts = { pending: 0, running: 0, blocked: 0, done: 0, skipped: 0 };
  const blockers = [], retries = [];
  for (const item of goal.plan) {
    if (!Object.hasOwn(counts, item.status)) throw new TypeError("unknown step status");
    counts[item.status]++;
    if (item.status === "blocked") {
      blockers.push({ step_id: item.id, reason: item.blocked_on ?? null, approval_id: item.approval_id ?? null });
    }
    if (item.status === "pending" && item.next_attempt_at) {
      retries.push({ step_id: item.id, at: item.next_attempt_at,
        remaining: Math.max(0, goal.max_attempts - item.attempts) });
    }
  }
  return {
    id: goal.id, status: goal.status, counts, blockers, retries,
    planning_session_id: goal.planning_session_id ?? null,
    proposed_steps: goal.proposed_plan?.steps.length ?? 0, tainted: goal.proposed_plan?.tainted ?? false,
  };
}

export function goalClient(client) {
  const get = async (key, signal) => client.request("GET", root + "/" + id(key), undefined, {}, signal);

  async function decide(reviewed, action, body) {
    if (!reviewed.proposed_plan || reviewed.planning_session_id) {
      throw new Error("expected a proposal with no replacement in progress");
    }
    const key = id(reviewed.id);
    const expected = JSON.stringify(reviewed);
    if (expected !== JSON.stringify(await get(key))) throw new Error("goal changed, review again");
    return client.request("POST", root + "/" + key + "/plan/" + action, body);
  }

  return {
    get,
    async list(options = {}) {
      fields(options, ["agent", "user_id", "session_id", "limit"]);
      const params = new URLSearchParams();
      for (const key of ["agent", "user_id"]) {
        if (options[key] !== undefined) params.set(key, text(options[key], key));
      }
      if (options.session_id !== undefined) params.set("session_id", id(options.session_id));
      if (options.limit !== undefined) {
        if (!Number.isInteger(options.limit) || options.limit < 1 || options.limit > 500) {
          throw new RangeError("limit must be 1 to 500");
        }
        params.set("limit", options.limit);
      }
      return (await client.request("GET", root + (params.size ? "?" + params : ""))).items;
    },
    async create(options) {
      fields(options, ["agent", "title", "description", "user_id", "session_id", "plan", "autorun", "max_attempts"]);
      const { agent, title, description = "", plan = [], autorun = false, user_id, session_id } = options;
      if (!Array.isArray(plan) || (autorun && !plan.length)) throw new TypeError("autorun needs a plan");
      const body = { ...controls({ autorun, max_attempts: options.max_attempts }),
        agent: text(agent, "agent"), title: text(title, "title"), description, plan: plan.map(step) };
      if (user_id !== undefined) body.user_id = text(user_id, "user_id");
      if (session_id !== undefined) body.session_id = id(session_id);
      return client.request("POST", root, body);
    },
    async configure(key, options) {
      fields(options, ["autorun", "max_attempts"]);
      const body = controls(options);
      if (!Object.keys(body).length) throw new TypeError("provide autorun or max_attempts");
      return client.request("PATCH", root + "/" + id(key), body);
    },
    async cancel(key) {
      return client.request("PATCH", root + "/" + id(key), { status: "cancelled" });
    },
    async plan(key, { planner } = {}) {
      const body = planner === undefined ? {} : { planner: text(planner, "planner") };
      return client.request("POST", root + "/" + id(key) + "/plan", body);
    },
    async waitPlan(ticket, { maxPolls = 60, intervalMs = 2000, signal } = {}) {
      const gid = id(ticket.goal_id), sid = id(ticket.session_id);
      if (!Number.isSafeInteger(maxPolls) || maxPolls < 1 || !Number.isFinite(intervalMs) ||
          intervalMs < 0 || intervalMs > 86400000) throw new RangeError("invalid polling options");
      for (let i = 0; i < maxPolls; i++) {
        if (i) await pause(intervalMs, signal);
        signal?.throwIfAborted();
        const goal = await get(gid, signal);
        signal?.throwIfAborted();
        if (goal.id !== gid || ["done", "cancelled"].includes(goal.status) || goal.plan.length) {
          throw new Error("goal changed or ended");
        }
        if (!goal.planning_session_id && goal.proposed_plan?.session_id === sid) return goal;
        if (goal.planning_session_id !== sid) throw new Error("planning session replaced or proposal unavailable");
      }
      throw new Error("no proposal within poll limit");
    },
    async accept(reviewed, options = {}) {
      fields(options, ["autorun", "confirm_tainted"]);
      const { autorun = false, confirm_tainted = false } = options;
      if (typeof autorun !== "boolean" || typeof confirm_tainted !== "boolean") {
        throw new TypeError("decision flags must be boolean");
      }
      if (reviewed.proposed_plan?.tainted && !confirm_tainted) {
        throw new Error("review untrusted content before confirming a tainted proposal");
      }
      if (reviewed.autorun && !autorun) throw new Error("disable autorun or explicitly request autorun");
      return decide(reviewed, "accept", { autorun, confirm_tainted });
    },
    reject: reviewed => decide(reviewed, "reject", {}),
  };
}
