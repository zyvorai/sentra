// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  analyzeMission, missionSnapshot, previewMission, renderMissionDashboard, runMission,
} from "@zyvor/sentra-agent/workflow";

const example = fileURLToPath(new URL("../examples/mission-scheduling.json", import.meta.url));
const config = JSON.parse(readFileSync(example));
const [cost, checks, assets, risks, runbook] = config.tasks;

function fixture(t, respond = () => undefined) {
  const dir = mkdtempSync(join(tmpdir(), "mission-scheduling-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const checkpoint = join(dir, "state");
  const calls = [], sessions = new Map();
  const client = { baseUrl: "http://localhost:9096", sessions: {
    async get(id) { return sessions.get(id); },
    async create(request) {
      calls.push(request);
      const session = { ...request, id: randomUUID(), async result() {
        const review = request.agent === config.reviewer;
        return await respond(request.input, review) ?? (review ? { passed: true } : request.input.taskId);
      } };
      sessions.set(session.id, session);
      return session;
    },
  } };
  const run = (source, options) => runMission(client, source, { checkpoint, approve: () => true, ...options });
  const starts = () => calls.filter(c => c.agent !== config.reviewer).map(c => c.input.taskId);
  return { run, checkpoint, calls, starts };
}

test("offline CLI compares schedules, path and worker bounds without exposing instructions", () => {
  const cli = fileURLToPath(new URL("../examples/mission.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [cli, "analyze", example], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!result.stdout.includes(config.objective));
  assert.ok(!result.stdout.includes(cost.instruction));
  const report = JSON.parse(result.stdout);
  assert.deepEqual(report, analyzeMission(config));
  assert.deepEqual(report.criticalPath, ["assets", "risks", "runbook"]);
  assert.equal(report.criticalDuration, 8);
  assert.equal(report.lowerBound, 8);
  assert.deepEqual(report.schedules.map(s => s.elapsed), [11, 10, 9]);
  for (const { timeline, peak } of report.schedules) {
    assert.equal(peak, 2);
    assert.equal(timeline.length, 5);
    for (const task of config.tasks) {
      const start = timeline.find(e => e.id === task.id).start;
      for (const id of task.needs ?? []) assert.ok(timeline.find(e => e.id === id).end <= start);
    }
  }
});

test("candidate analysis accepts only operator scheduling options", () => {
  const { tasks, ...rest } = config;
  const dynamic = { ...rest, planner: "planner", maxSessions: 21 };
  assert.equal(analyzeMission(dynamic, tasks).maximum, 21);
  assert.throws(() => analyzeMission(dynamic, [{ ...cost, schedule: "ready" }]));
  assert.throws(() => analyzeMission(config, tasks));
  for (const durations of [null, [], { missing: 2 }, { cost: 0 }, { cost: 1.5 }, { cost: 86401 }]) {
    assert.throws(() => analyzeMission({ ...config, durations }));
  }
  assert.throws(() => previewMission({ ...config, schedule: "fast" }));
  const task = { ...cost, capability: "constructor" };
  const workers = [{ agent: "worker", capabilities: ["constructor"] }];
  assert.equal(analyzeMission({ ...rest, tasks: [task], workers, durations: {} }).criticalDuration, 1);
});

for (const schedule of [undefined, "ready", "critical"]) {
  test((schedule ?? "default") + " scheduling respects review boundaries during overlap", async t => {
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const { run, starts, calls, checkpoint } = fixture(t, async (input, review) => {
      if (review && input.taskId === "cost") await gate;
    });
    const source = { ...config, tasks: [cost, assets, risks] };
    if (schedule) source.schedule = schedule;
    else delete source.schedule;
    const pending = run(source);
    await setImmediate();
    try {
      const view = missionSnapshot(checkpoint);
      assert.equal(view.schedule, schedule ?? "layered");
      assert.equal(view.tasks[0].status, "reviewing");
      assert.equal(view.tasks[2].status, schedule ? "accepted" : "queued");
      assert.ok(renderMissionDashboard(checkpoint).includes("Schedule · " + view.schedule));
    } finally {
      release();
    }
    const result = await pending;
    assert.deepEqual(result.tasks.map(t => t.id), ["cost", "assets", "risks"]);
    assert.deepEqual(starts(), schedule === "critical" ? ["assets", "cost", "risks"] : ["cost", "assets", "risks"]);
    assert.deepEqual(calls.find(c => c.input.taskId === "risks").input.dependencies, { assets: "assets" });
  });
}

test("priority overrides rank and serial execution matches simulation", async t => {
  const source = { ...config, concurrency: 1, tasks: [{ ...checks, priority: 10 }, cost, assets, risks, runbook] };
  const { run, starts, calls } = fixture(t);
  await run(source);
  assert.equal(starts()[0], "checks");
  assert.deepEqual(starts(), analyzeMission(source).schedules[2].timeline.map(e => e.id));
  await run(source, { resume: true });
  assert.equal(calls.length, 10);
  await assert.rejects(run({ ...source, schedule: "ready" }, { resume: true }), /mismatch/);
  await assert.rejects(run({ ...source, durations: {} }, { resume: true }), /mismatch/);
});

test("rejection blocks descendants while independent tasks finish", async t => {
  const { run, starts } = fixture(t, (input, review) =>
    review && input.taskId === "assets" ? { passed: false, feedback: "retry" } : undefined);
  const result = await run(config);
  assert.equal(result.status, "needs_review");
  assert.deepEqual(result.tasks.map(t => t.status), ["accepted", "accepted", "rejected", "blocked", "blocked"]);
  assert.deepEqual(starts().sort(), ["assets", "assets", "checks", "cost"]);
});

test("a busy worker does not prevent admission on another deployment", async t => {
  const source = { ...config, schedule: "ready", tasks: [assets, checks, cost], workers: [
    { agent: "inventory", capabilities: ["inventory"] }, { agent: "finance", capabilities: ["cost"] },
  ], durations: { inventory: 4, cost: 1 } };
  const report = analyzeMission(source);
  assert.equal(report.lowerBound, 8);
  assert.deepEqual(report.schedules[1].timeline.map(e => e.start), [0, 0, 4]);
  const { run, starts } = fixture(t);
  await run(source);
  assert.deepEqual(starts(), ["assets", "cost", "checks"]);
});
