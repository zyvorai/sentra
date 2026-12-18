// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { Sentra } from "@zyvor/sentra-agent";
import { join } from "node:path";
import {
  analyzeMission, previewMission, missionSnapshot, renderMissionDashboard, runMission,
} from "@zyvor/sentra-agent/workflow";

const fixed = JSON.parse(readFileSync(new URL("../examples/mission-fixed.json", import.meta.url)));
const config = { ...fixed, maxRetries: 1, failurePolicy: "isolate", maxSessions: 24, schedule: "ready" };

function fixture(t, decide) {
  const dir = mkdtempSync(join(tmpdir(), "mission-resilience-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const checkpoint = join(dir, "state");
  const sessions = new Map(), calls = [], events = [];
  const client = { baseUrl: "http://localhost:9096", sessions: {
    async get(id) { return sessions.get(id); },
    async create(req) {
      calls.push(req);
      const retained = [...sessions.values()].find(s => s.request_id === req.request_id);
      if (retained) return retained;
      const status = decide(req);
      const session = { ...req, id: randomUUID(), status, async result() {
        if (status !== "completed") throw new Error("private provider error");
        if (req.agent === "planner") return { tasks: fixed.tasks };
        if (req.agent === fixed.reviewer) return { passed: true };
        return "answer for " + req.input.taskId;
      } };
      sessions.set(session.id, session);
      return session;
    },
  } };
  const run = (source = config, options = {}) => runMission(client, source, {
    checkpoint, approve: () => true, onProgress: e => events.push(e), ...options,
  });
  return { checkpoint, run, calls, sessions, client, events };
}

test("retry limits reserve worst-case capacity before dispatch, including dynamic planning", async t => {
  assert.equal(previewMission(config).maximum, 24);
  assert.equal(analyzeMission(config).maximum, 24);
  for (const maxRetries of [-1, 4, 1.1, null]) assert.throws(() => previewMission({ ...config, maxRetries }));
  assert.throws(() => previewMission({ ...config, failurePolicy: "ignore" }));
  const { run, calls } = fixture(t, () => "completed");
  await assert.rejects(run({ ...config, maxSessions: 23 }), /budget/);
  assert.equal(calls.length, 0);
  const { tasks, ...dynamic } = config;
  await assert.rejects(run({ ...dynamic, planner: "planner" }), /budget/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].input.maxTasks, 2);
});

for (const role of ["worker", "reviewer"]) {
  test(role + " retry uses a unique request and resumes without duplicate work", async t => {
    const { run, calls, checkpoint, events } = fixture(t, req =>
      req.request_id.endsWith(":" + role + ":risks:0") ? "failed" : "completed");
    const result = await run();
    assert.equal(result.status, "completed");
    assert.equal(result.sessions, 7);
    const attempts = calls.filter(c => c.request_id.includes(":" + role + ":risks:"));
    assert.equal(attempts.length, 2);
    assert.equal(attempts[1].request_id, attempts[0].request_id + ":1");
    assert.deepEqual(attempts[0].input, attempts[1].input);
    assert.equal(events.filter(e => e.event === "retrying").length, 1);
    const view = missionSnapshot(checkpoint);
    assert.equal(view.retries, 1);
    assert.equal(view.revisions, 0);
    assert.equal(view.sessions.filter(s => s.status === "failed").length, 1);
    assert.doesNotMatch(readFileSync(checkpoint, "utf8") + JSON.stringify(events), /private provider error/);
    assert.deepEqual(await run(config, { resume: true }), result);
    assert.equal(calls.length, 7);
  });
}

for (const reason of ["failed", "expired", "cancelled"]) {
  test(reason + " review isolates descendants and keeps independent work", async t => {
    const { run, calls, checkpoint } = fixture(t, req =>
      req.agent === fixed.reviewer && req.input.taskId === "risks" ? reason : "completed");
    const result = await run();
    assert.equal(result.status, "needs_review");
    assert.deepEqual(result.tasks[0], { id: "risks", status: "failed", role: "reviewer",
      reason, rounds: 1, attempts: reason === "failed" ? 2 : 1 });
    assert.equal(result.tasks[1].status, "accepted");
    assert.deepEqual(result.tasks[2].blockedBy, ["risks"]);
    assert.ok(!calls.some(c => c.input.taskId === "memo"));
    const view = missionSnapshot(checkpoint);
    assert.deepEqual(view.tasks[2].blockedBy, ["risks"]);
    assert.equal(view.counts.failed, 1);
    assert.match(renderMissionDashboard(checkpoint), /1 failed/);
    assert.doesNotMatch(renderMissionDashboard(checkpoint), /private provider error/);
  });
}

test("unknown failures, identity drift and planner failures remain fatal", async t => {
  const a = fixture(t, () => "running");
  await assert.rejects(a.run({ ...config, concurrency: 1 }), /private provider/);
  assert.equal(a.calls.length, 1);
  const b = fixture(t, () => "failed");
  b.client.sessions.get = async id => ({ ...b.sessions.get(id), request_id: "mismatch" });
  await assert.rejects(b.run({ ...config, concurrency: 1 }), /unexpected mission session/);
  assert.equal(b.calls.length, 1);
  const c = fixture(t, () => "failed");
  const { tasks, ...dynamic } = config;
  await assert.rejects(c.run({ ...dynamic, planner: "planner" }), /private provider/);
  assert.equal(c.calls.length, 1);
});

test("default stops immediately and stop policy halts after the configured replacements", async t => {
  for (const maxRetries of [0, 1]) {
    const { run, calls } = fixture(t, () => "failed");
    const source = { ...fixed, concurrency: 1, maxSessions: 24 };
    if (maxRetries) source.maxRetries = maxRetries;
    await assert.rejects(run(source), maxRetries ? /session failed/ : /private provider/);
    assert.equal(calls.length, maxRetries + 1);
  }
});

test("lost replacement response resumes using the same request ID", async t => {
  const { run, client, sessions, calls } = fixture(t, req =>
    req.request_id.endsWith(":worker:risks:0") ? "failed" : "completed");
  const create = client.sessions.create;
  let lost = false;
  client.sessions.create = async req => {
    const session = await create(req);
    if (!lost && req.request_id.endsWith(":risks:0:1")) {
      lost = true;
      throw new Error("response lost");
    }
    return session;
  };
  const source = { ...config, concurrency: 1 };
  await assert.rejects(run(source), /response lost/);
  assert.equal((await run(source, { resume: true })).status, "completed");
  assert.equal(calls[1].request_id, calls[2].request_id);
  assert.equal(sessions.size, 7);
  sessions.values().next().value.status = "completed";
  await assert.rejects(run(source, { resume: true }), /failure changed/);
});

test("operator cancellation during confirmation prevents another dispatch", async t => {
  const { run, calls, client, sessions } = fixture(t, () => "failed");
  const controller = new AbortController();
  client.sessions.get = async id => {
    controller.abort(new Error("operator stopped"));
    return sessions.get(id);
  };
  await assert.rejects(run({ ...config, concurrency: 1 }, { signal: controller.signal }), /operator stopped/);
  assert.equal(calls.length, 1);
});

test("Sentra confirms an SSE failure before replacing a session and reviewing the new answer", async t => {
  const { checkpoint } = fixture(t);
  const calls = [];
  let current, starts = 0;
  const api = new Sentra({ fetch: async (url, init) => {
    if (init.method === "POST") {
      current = { ...JSON.parse(init.body), id: randomUUID(), status: "running" };
      calls.push(current.agent);
      starts++;
      return Response.json(current);
    }
    if (url.endsWith("/events?after=0")) {
      const event = { seq: 1, session_id: current.id, kind: starts === 1 ? "session.failed" : "session.result",
        data: starts === 1 ? { error: "private" } : starts === 2 ? "replacement" : { passed: true } };
      return new Response("data: " + JSON.stringify(event) + "\n\n");
    }
    assert.ok(url.endsWith("/sessions/" + current.id));
    calls.push("confirmed");
    return Response.json({ ...current, status: "failed" });
  } });
  const result = await runMission(api, { ...config, tasks: fixed.tasks.slice(0, 1) },
    { checkpoint, approve: () => true });
  assert.deepEqual(calls, [fixed.workers[0].agent, "confirmed", fixed.workers[0].agent, fixed.reviewer]);
  assert.equal(result.tasks[0].value, "replacement");
  assert.equal(current.input.candidate, "replacement");
});
