// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { setImmediate } from "node:timers/promises";
import { previewMission, runMission, workflowStatus } from "@zyvor/sentra-agent/workflow";
import { buildBundle } from "../src/bundle.js";

const tasks = [
  { id: "risks", capability: "risk", instruction: "Find risks" },
  { id: "plan", capability: "planning", instruction: "Plan", priority: 9 },
  { id: "memo", capability: "synthesis", instruction: "Write", needs: ["risks", "plan"], collect: ["risks"] },
];
const example = JSON.parse(readFileSync(new URL("../examples/mission.json", import.meta.url)));
const { planner, ...withoutPlanner } = example;
const fixed = { ...withoutPlanner, tasks };
const agents = {};
for (const role of ["planner", "worker", "reviewer"]) {
  const entry = fileURLToPath(new URL("../../../examples/merion-agents/mission-" + role + "/agent.ts", import.meta.url));
  const { bundle } = await buildBundle(entry);
  agents["mission-" + role] = (await import("data:text/javascript;base64," + Buffer.from(bundle).toString("base64"))).default;
}

function setup(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "mission-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const checkpoint = join(dir, "state");
  const calls = [], events = [], stored = new Map();
  let active = 0, peak = 0;
  const client = { baseUrl: "http://localhost:9096", sessions: {
    async get(id) { return stored.get(id); },
    async create(req) {
      calls.push(req);
      const existing = [...stored.values()].find(item => item.request_id === req.request_id);
      if (existing) return existing;
      const { agent, input } = req;
      const session = { ...req, id: randomUUID(), async result() {
        if (session.answer !== undefined) return session.answer;
        peak = Math.max(peak, ++active);
        await setImmediate();
        active--;
        const model = { configured: true, async chat(messages) {
          assert.deepEqual(JSON.parse(messages[1].content), input);
          if (agent === planner) return { text: JSON.stringify({ tasks: options.tasks ?? tasks }) };
          if (agent === example.reviewer) {
            const decision = options.review?.(input) ?? { passed: true };
            return { text: JSON.stringify(decision) };
          }
          return { text: "secret answer for " + input.taskId + (input.revision ? " revised" : "") };
        } };
        session.answer = await agents[agent].run({ input, model });
        return session.answer;
      } };
      stored.set(session.id, session);
      return session;
    },
  } };
  const run = (config = example, opts = {}) => runMission(client, config, {
    checkpoint, approve: () => true, onProgress: event => events.push(event), ...opts,
  });
  return { run, calls, events, checkpoint, stored, client, peak: () => peak };
}

test("packaged planner, parallel workers and independent review share only requested outputs", async t => {
  const { run, calls, events, peak } = setup(t);
  const phases = [];
  const result = await run({ ...example, user_id: "alice" }, { approve: decision => {
    phases.push(decision.phase);
    if (decision.plan) decision.plan.tasks[0].agent = "unexpected";
    return true;
  } });
  assert.deepEqual(phases, ["plan", "delivery"]);
  assert.equal(result.status, "completed");
  assert.equal(result.maximum, 13);
  assert.equal(result.sessions, 7);
  assert.equal(peak(), 2);
  assert.equal(calls[1].input.taskId, "plan");
  assert.deepEqual(calls[5].input.dependencies, { risks: "secret answer for risks" });
  assert.ok(calls.every(req => req.user_id === "alice"));
  assert.equal(new Set(calls.map(req => req.request_id)).size, 7);
  assert.doesNotMatch(JSON.stringify(events), /secret|migration|alice/);
});

test("preview balances deployments by slots and rejects invalid dependency graphs", () => {
  const workers = [1, 2].map(slots => ({ agent: "worker-" + slots, slots, capabilities: ["risk"] }));
  const config = { ...fixed, workers, tasks: ["a", "b", "c"].map(id => ({ ...tasks[0], id })) };
  assert.deepEqual(previewMission(config).tasks.map(s => s.agent), ["worker-1", "worker-2", "worker-2"]);
  for (const patch of [{ needs: ["risks"] }, { collect: ["other"] }, { agent: "evil" },
    { id: "plan" }, { capability: "unknown" }, { needs: ["memo"] }]) {
    assert.throws(() => previewMission({ ...fixed, tasks: [{ ...tasks[0], ...patch }, ...tasks.slice(1)] }));
  }
});

test("upper bounds reject before fixed dispatch or immediately after dynamic planning", async t => {
  const { run, calls } = setup(t);
  await assert.rejects(run({ ...fixed, maxSessions: 11 }), /budget/);
  await assert.rejects(run({ ...fixed, maxRevisions: 4 }), /limit/);
  await assert.rejects(run({ ...fixed, reviewer: "mission-worker" }), /separate/);
  assert.equal(calls.length, 0);
  await assert.rejects(run({ ...example, maxSessions: 12 }), /budget/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].input.maxTasks, 2);
});

test("failed review revises only the affected task and passes the approved replacement downstream", async t => {
  const { run, calls, events } = setup(t, { review: input =>
    input.taskId === "risks" && !input.candidate.endsWith("revised")
      ? { passed: false, feedback: "Add evidence" } : { passed: true } });
  const result = await run(fixed);
  assert.equal(result.sessions, 8);
  assert.equal(result.tasks[0].rounds, 2);
  assert.deepEqual(calls.find(req => req.input.revision).input.revision,
    { feedback: "Add evidence", previous: "secret answer for risks" });
  assert.equal(calls.at(-1).input.dependencies.risks, "secret answer for risks revised");
  assert.equal(events.filter(e => e.event === "revising").length, 1);
});

test("exhausted reviews block descendants while independent work survives", async t => {
  const { run, calls } = setup(t, { review: input =>
    input.taskId === "risks" ? { passed: false, feedback: "Unresolved" } : { passed: true } });
  const result = await run(fixed);
  assert.equal(result.status, "needs_review");
  assert.deepEqual(result.tasks.map(task => task.status), ["rejected", "accepted", "blocked"]);
  assert.deepEqual(result.tasks[2].blockedBy, ["risks"]);
  assert.equal(calls.length, 6);
  assert.equal(result.tasks[0].value, undefined);
});

test("nonboolean verdicts and unauthorized planner fields fail closed", async t => {
  const bad = setup(t, { review: () => ({ passed: "yes" }) });
  await assert.rejects(bad.run(fixed), /verdict/);
  const injected = setup(t, { tasks: [{ ...tasks[0], agent: "override" }] });
  await assert.rejects(injected.run(), /unexpected/);
  assert.equal(injected.calls.length, 1);
});

test("declining either gate withholds outputs and checkpoint recovery asks again", async t => {
  const { run, calls, checkpoint } = setup(t);
  const first = await run(example, { approve: () => "yes" });
  assert.equal(first.status, "declined");
  assert.equal(calls.length, 1);
  const second = await run(example, { resume: true, approve: event => event.phase === "plan" });
  assert.deepEqual(second.tasks, []);
  assert.equal(second.status, "declined");
  const third = await run(example, { resume: true });
  assert.equal(third.status, "completed");
  assert.equal(calls.length, 7);
  assert.equal(workflowStatus(checkpoint).jobs.length, 7);
  assert.doesNotMatch(readFileSync(checkpoint, "utf8"), /secret|migration|memo for/);
});

test("same request ID after an ambiguous POST and no reuse after identity drift", async t => {
  const { client, run, calls, stored } = setup(t);
  const create = client.sessions.create;
  client.sessions.create = async req => { await create(req); throw Error("lost response"); };
  await assert.rejects(run(), /lost response/);
  client.sessions.create = create;
  await run(example, { resume: true });
  assert.equal(calls[0].request_id, calls[1].request_id);
  assert.equal(stored.size, 7);
  await assert.rejects(run({ ...example, objective: "new" }, { resume: true }), /mismatch/);
  const first = stored.values().next().value;
  first.answer = { tasks: [] };
  await assert.rejects(run(example, { resume: true }), /retained/);
  first.agent = "other";
  await assert.rejects(run(example, { resume: true }), /unexpected/);
});

test("worker slots cap concurrency and cancellation prevents further sessions", async t => {
  const { run, peak } = setup(t);
  await run({ ...fixed, workers: [{ ...fixed.workers[0], slots: 1 }] });
  assert.equal(peak(), 1);
  const other = setup(t);
  const controller = new AbortController();
  await assert.rejects(other.run(fixed, { signal: controller.signal, onProgress: () => controller.abort() }),
    { name: "AbortError" });
  assert.equal(other.calls.length, 0);
  assert.equal((await other.run(fixed, { resume: true })).status, "completed");
});
