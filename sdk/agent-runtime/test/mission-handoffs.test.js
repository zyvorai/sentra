// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import {
  analyzeMission, missionSnapshot, previewMission, renderMissionDashboard, runMission,
} from "@zyvor/sentra-agent/workflow";

const source = JSON.parse(readFileSync(new URL("../examples/mission-handoffs.json", import.meta.url)));
const [first, second, third] = source.tasks;
const parallel = { ...source, schedule: "ready", tasks: [
  first, second, third, { ...third, id: "followup" },
] };

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "handoff-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const checkpoint = join(dir, "run");
  const calls = [], sessions = new Map(), events = [];
  const api = { baseUrl: "http://localhost:9096", sessions: {
    async get(id) { return sessions.get(id); },
    async create(req) {
      calls.push(req);
      const session = { ...req, id: randomUUID(), async result() {
        if (req.agent === "planner") return { tasks: source.tasks };
        if (req.agent === source.reviewer) return { passed: true };
        return "private answer for " + req.input.taskId;
      } };
      sessions.set(session.id, session);
      return session;
    },
  } };
  const run = (config = source, options = {}) => runMission(api, config, {
    checkpoint, approve: () => true, approveHandoff: () => true,
    onProgress: event => events.push(event), ...options,
  });
  return { run, calls, events, checkpoint };
}

test("preview follows indirect sources even for reverse declaration order", () => {
  const plan = previewMission({ ...source, tasks: [third, second, first] });
  assert.deepEqual(plan.handoffs, [
    { taskId: "summary", origins: ["findings"], review: [] },
    { taskId: "update", origins: ["summary", "findings"], review: ["findings"] },
  ]);
  assert.deepEqual(analyzeMission(source).handoffs, plan.handoffs);
  const denied = { ...source, handoffs: source.handoffs.slice(0, 2) };
  assert.throws(() => previewMission(denied), /denied from findings to update/);
  assert.throws(() => analyzeMission(denied), /denied/);
});

test("an empty policy permits ordering without sharing and rejects direct sharing", async t => {
  const { run, calls } = fixture(t);
  await assert.rejects(run({ ...source, handoffs: [] }), /denied/);
  assert.equal(calls.length, 0);
  const ordered = { ...source, handoffs: [], tasks: [first, { ...second, collect: [] }] };
  assert.equal((await run(ordered)).status, "completed");
  assert.deepEqual(calls[2].input.dependencies, {});
});

test("invalid rules and missing callback fail before planner dispatch", async t => {
  const { run, calls } = fixture(t);
  const { tasks, ...dynamic } = source;
  const rule = source.handoffs[0];
  for (const handoffs of [null, {}, [rule, rule], [{ ...rule, action: "yes" }],
    [{ ...rule, from: "unknown" }], [{ ...rule, extra: 1 }]]) {
    await assert.rejects(run({ ...dynamic, planner: "planner", handoffs }), /handoff/);
  }
  await assert.rejects(run({ ...dynamic, planner: "planner" }, { approveHandoff: undefined }), /callback/);
  assert.equal(calls.length, 0);
});

test("dynamic plan cannot route around an omitted rule", async t => {
  const { run, calls } = fixture(t);
  const { tasks, ...dynamic } = source;
  await assert.rejects(run({ ...dynamic, planner: "planner", handoffs: dynamic.handoffs.slice(0, 2) }), /denied/);
  assert.deepEqual(calls.map(c => c.agent), ["planner"]);
});

test("review displays only direct answers and isolates callback mutations", async t => {
  const { run, calls, checkpoint, events } = fixture(t);
  let prompts = 0;
  const result = await run(source, { approveHandoff(request) {
    prompts++;
    assert.equal(request.taskId, "update");
    assert.equal(request.reviewer, source.reviewer);
    assert.deepEqual(request.dependencies, { summary: "private answer for summary" });
    assert.deepEqual(request.review, ["findings"]);
    assert.equal(missionSnapshot(checkpoint).counts.awaiting_handoff, 1);
    assert.match(renderMissionDashboard(checkpoint), /Review required/);
    assert.equal(calls.length, 4);
    request.dependencies.summary = "modified";
    request.origins.length = 0;
    return true;
  } });
  assert.equal(prompts, 1);
  assert.equal(result.status, "completed");
  for (const req of calls.slice(4)) assert.deepEqual(req.input.dependencies, { summary: "private answer for summary" });
  assert.doesNotMatch(readFileSync(checkpoint, "utf8") + JSON.stringify(events) +
    renderMissionDashboard(checkpoint), /private answer|Draft a customer/);
});

test("a declined transfer blocks descendants but independent work finishes", async t => {
  const { run, calls, checkpoint } = fixture(t);
  const tasks = [...source.tasks, { ...first, id: "dependent", needs: ["update"] }, { ...first, id: "other" }];
  const result = await run({ ...source, tasks }, { approveHandoff: () => "yes" });
  assert.equal(result.status, "needs_review");
  assert.deepEqual(result.tasks[2], { id: "update", status: "withheld" });
  assert.deepEqual(result.tasks[3].blockedBy, ["update"]);
  assert.equal(result.tasks[4].status, "accepted");
  assert.ok(!calls.some(c => ["update", "dependent"].includes(c.input.taskId)));
  assert.deepEqual(missionSnapshot(checkpoint).tasks[3].blockedBy, ["update"]);
});

test("parallel branches serialize approvals and make independent decisions", async t => {
  const { run } = fixture(t);
  let busy = false;
  const visited = [];
  const result = await run(parallel, { async approveHandoff(request) {
    assert.equal(busy, false);
    busy = true;
    visited.push(request.taskId);
    await setImmediate();
    busy = false;
    return request.taskId === "followup";
  } });
  assert.deepEqual(visited, ["update", "followup"]);
  assert.deepEqual(result.tasks.slice(2).map(task => task.status), ["withheld", "accepted"]);
});

test("resume repeats approval without reissuing completed sessions", async t => {
  const { run, calls } = fixture(t);
  await run();
  const secondRun = await run(source, { resume: true, approveHandoff: () => false });
  assert.equal(secondRun.tasks[2].status, "withheld");
  assert.equal(calls.length, 6);
  const { handoffs, ...unguarded } = source;
  await assert.rejects(run(unguarded, { resume: true }), /mismatch/);
});

test("a failed or cancelled review stops pending transfers", async t => {
  for (const cancel of [true, false]) {
    const { run, calls } = fixture(t);
    const controller = new AbortController();
    let prompts = 0;
    await assert.rejects(run(parallel, { signal: controller.signal, approveHandoff() {
      prompts++;
      if (!cancel) throw Error("closed");
      controller.abort();
      return true;
    } }), /closed|abort/i);
    assert.equal(prompts, 1);
    assert.equal(calls.length, 4);
  }
});
