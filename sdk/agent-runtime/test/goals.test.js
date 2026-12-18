// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { Sentra, goalProgress } from "../src/index.js";

const id = randomUUID(), sid = randomUUID();
const path = "/v1/goals/" + id;
const ticket = { goal_id: id, session_id: sid };
const proposal = { session_id: sid, tainted: false, steps: [{ title: "read", input: "private" }] };
const goal = { id, plan: [], status: "open", proposed_plan: proposal, autorun: false };
const waiting = { ...goal, planning_session_id: sid, proposed_plan: { ...proposal, session_id: randomUUID() } };

function fixture(...responses) {
  const calls = [];
  const client = new Sentra({ token: "mock", fetch: async (url, init) => {
    assert.equal(init.headers.authorization, "Bearer mock");
    calls.push([init.method, url.slice(client.baseUrl.length), init.body && JSON.parse(init.body)]);
    return Response.json(responses.shift() ?? goal);
  } });
  return { api: client.goals, calls };
}

test("encoded filters, manual creation, controls and cancellation", async () => {
  const { api, calls } = fixture({ items: [goal] });
  assert.deepEqual(await api.list({ agent: "a & b", user_id: "x", session_id: sid, limit: 5 }), [goal]);
  const input = { agent: "a", title: "review", plan: [{ title: "send", requires_approval: true }] };
  await api.create(input);
  await api.configure(id, { autorun: false, max_attempts: 2 });
  await api.cancel(id);
  assert.deepEqual(calls, [
    ["GET", "/v1/goals?agent=a+%26+b&user_id=x&session_id=" + sid + "&limit=5", undefined],
    ["POST", "/v1/goals", { ...input, description: "", autorun: false }],
    ["PATCH", path, { autorun: false, max_attempts: 2 }],
    ["PATCH", path, { status: "cancelled" }],
  ]);
});

test("invalid definitions cannot submit or silently lose approval fields", async () => {
  const { api, calls } = fixture();
  for (const options of [{ autorun: true }, { max_attempts: 11 }, { autorun: 1 },
    { plan: [{ title: "x", requiresApproval: true }] }, { plan: [{ title: "x", input: "😀".repeat(4096) }] },
    { plan: [{ title: "x", approval_reason: "a".repeat(241) }] }]) {
    await assert.rejects(api.create({ agent: "a", title: "b", ...options }));
  }
  await assert.rejects(api.configure(id, {}));
  await assert.rejects(api.get("../sessions"));
  await assert.rejects(api.list({ limit: 501 }));
  assert.equal(calls.length, 0);
});

test("wait skips the previous proposal and never decides automatically", async () => {
  const { api, calls } = fixture(ticket, waiting, goal);
  const started = await api.plan(id, { planner: "planner" });
  assert.deepEqual(await api.waitPlan(started, { intervalMs: 0, maxPolls: 2 }), goal);
  assert.deepEqual(calls, [["POST", path + "/plan", { planner: "planner" }],
    ["GET", path, undefined], ["GET", path, undefined]]);
});

test("supersession, timeout, cancellation and wrong identity end polling", async () => {
  for (const change of [{ planning_session_id: randomUUID() }, { id: randomUUID() }, { status: "done" }]) {
    await assert.rejects(fixture({ ...goal, ...change }).api.waitPlan(ticket));
  }
  await assert.rejects(fixture(waiting).api.waitPlan(ticket, { maxPolls: 1 }), /poll limit/);
  const { api, calls } = fixture();
  await assert.rejects(api.waitPlan(ticket, { signal: AbortSignal.abort() }), { name: "AbortError" });
  assert.equal(calls.length, 0);
});

test("decisions re-read before writing and stop on stale or replacing proposals", async () => {
  const changed = { ...goal, proposed_plan: { ...proposal, steps: [{ title: "different" }] } };
  for (const method of ["accept", "reject"]) {
    const { api, calls } = fixture(changed);
    await assert.rejects(api[method](waiting), /replacement/);
    await assert.rejects(api[method](goal), /changed/);
    assert.deepEqual(calls, [["GET", path, undefined]]);
  }
});

test("taint and existing autorun require independent opt-ins", async () => {
  const risky = { ...goal, autorun: true, proposed_plan: { ...proposal, tainted: true } };
  const { api, calls } = fixture(risky, goal, goal);
  await assert.rejects(api.accept(risky, { autorun: true }), /tainted/);
  await assert.rejects(api.accept(risky, { confirm_tainted: true }), /autorun/);
  await assert.rejects(api.accept(risky, { confirm_tainted: "false" }));
  assert.equal(calls.length, 0);
  await api.accept(risky, { autorun: true, confirm_tainted: true });
  await api.reject(goal);
  assert.deepEqual(calls[1], ["POST", path + "/plan/accept", { autorun: true, confirm_tainted: true }]);
  assert.deepEqual(calls[3], ["POST", path + "/plan/reject", {}]);
});

test("progress reports blockers and retry allowance without user content", () => {
  const summary = goalProgress({ ...goal, max_attempts: 3, plan: [
    { id: "a", status: "blocked", blocked_on: "approval", approval_id: sid, last_error: "private" },
    { id: "b", status: "pending", attempts: 2, next_attempt_at: "later", input: "private" },
    { id: "c", status: "skipped" },
  ] });
  assert.equal(summary.counts.skipped, 1);
  assert.deepEqual(summary.blockers, [{ step_id: "a", reason: "approval", approval_id: sid }]);
  assert.deepEqual(summary.retries, [{ step_id: "b", at: "later", remaining: 1 }]);
  assert.doesNotMatch(JSON.stringify(summary), /private/);
});
