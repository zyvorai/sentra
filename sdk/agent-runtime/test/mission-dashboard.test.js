// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { missionSnapshot, renderMissionDashboard, runMission } from "@zyvor/sentra-agent/workflow";

const cli = fileURLToPath(new URL("../examples/mission-dashboard.mjs", import.meta.url));
const config = JSON.parse(readFileSync(new URL("../examples/mission-fixed.json", import.meta.url)));
const secret = /rollback triggers|evidence and go|sensitive|private-user|fingerprint|outputHash|request_id/i;

function fixture(t, reject = false) {
  const dir = mkdtempSync(join(tmpdir(), "sentra-dashboard-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const checkpoint = join(dir, "checkpoint.json");
  const stored = new Map();
  const client = { baseUrl: "http://localhost:9096", sessions: {
    async get(id) { return stored.get(id); },
    async create(req) {
      const session = { ...req, id: randomUUID(), async result() {
        if (req.agent === config.reviewer) {
          if (reject && req.input.taskId === "risks") return { passed: false, feedback: "sensitive feedback" };
          return { passed: true };
        }
        return "sensitive answer";
      } };
      stored.set(session.id, session);
      return session;
    },
  } };
  const run = (options = {}) => runMission(client, { ...config, user_id: "private-user" },
    { checkpoint, approve: () => true, ...options });
  const read = () => JSON.parse(readFileSync(checkpoint, "utf8"));
  const write = state => writeFileSync(checkpoint, JSON.stringify(state));
  return { checkpoint, dir, read, write, run, client };
}

test("phase snapshots precede callbacks and omit sensitive data", async t => {
  const { run, checkpoint } = fixture(t);
  const phases = [], states = new Set();
  await run({
    approve() {
      const view = missionSnapshot(checkpoint);
      phases.push(view.phase);
      assert.doesNotMatch(JSON.stringify(view), secret);
      return true;
    },
    onProgress() {
      for (const task of missionSnapshot(checkpoint).tasks) states.add(task.status);
    },
  });
  assert.deepEqual(phases, ["plan_review", "delivery_review"]);
  for (const expected of ["working", "reviewing", "accepted"]) assert.ok(states.has(expected));
  const view = missionSnapshot(checkpoint);
  assert.equal(view.counts.accepted, 3);
  assert.equal(view.limit, 12);
  assert.equal(view.remaining, 6);
  assert.equal(view.revisions, 0);
  assert.equal(view.phase, "completed");
  assert.equal(view.tasks[2].layer, 2);
  assert.deepEqual(view.tasks[2].collect, ["risks", "rollback"]);
  assert.doesNotMatch(renderMissionDashboard(checkpoint), secret);
});

test("failed review traces blockers and counts replacement rounds", async t => {
  const { run, checkpoint } = fixture(t, true);
  await run();
  const view = missionSnapshot(checkpoint);
  assert.equal(view.phase, "needs_review");
  assert.equal(view.counts.rejected, 1);
  assert.equal(view.counts.blocked, 1);
  assert.equal(view.revisions, 1);
  assert.equal(view.tasks[0].rounds, 2);
  assert.deepEqual(view.tasks[2].blockedBy, ["risks"]);
  const html = renderMissionDashboard(checkpoint);
  assert.match(html, /Blocked by/);
  assert.match(html, /href="#task-risks"/);
  assert.doesNotMatch(html, /<script|http-equiv="refresh"|sensitive/i);
});

test("a decline or interrupted callback cannot authorize execution on resume", async t => {
  const { run, checkpoint } = fixture(t);
  await run({ approve: () => false });
  assert.equal(missionSnapshot(checkpoint).phase, "declined");
  assert.equal(missionSnapshot(checkpoint).sessions.length, 0);
  await assert.rejects(run({ resume: true, approve: () => { throw Error("private issue"); } }));
  assert.equal(missionSnapshot(checkpoint).phase, "interrupted");
  assert.doesNotMatch(renderMissionDashboard(checkpoint), /private issue/);
  const phases = [];
  await run({ resume: true, approve: req => { phases.push(req.phase); return true; } });
  assert.deepEqual(phases, ["plan", "delivery"]);
  assert.equal(missionSnapshot(checkpoint).phase, "completed");
});

test("legacy checkpoints rebuild monitoring data from the mission on resume", async t => {
  const { run, read, write, checkpoint } = fixture(t);
  await run();
  const state = read();
  delete state.monitor;
  write(state);
  assert.throws(() => missionSnapshot(checkpoint), /unavailable/);
  await run({ resume: true });
  assert.equal(missionSnapshot(checkpoint).counts.accepted, 3);
});

test("invalid labels and corrupted dependency links cannot render", async t => {
  const { run, checkpoint, read, write } = fixture(t);
  await run();
  const original = read();
  for (const mutate of [
    state => { state.monitor.tasks[0].agent = "<img>"; },
    state => { state.monitor.tasks[0].needs = ["memo"]; },
    state => { state.monitor.tasks[2].collect = ["other"]; },
    state => { state.monitor.tasks[0].status = "__proto__"; },
    state => { state.jobs[0].sessionId = "<script>"; },
    state => { state.monitor.phase = "<script>"; },
  ]) {
    const state = structuredClone(original);
    mutate(state);
    write(state);
    assert.throws(() => renderMissionDashboard(checkpoint), /invalid/);
  }
});

test("static CLI supports private HTML export and structured inspection", async t => {
  const { run, dir, checkpoint } = fixture(t);
  await run();
  const file = join(dir, "report.html");
  const invoke = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
  assert.equal(JSON.parse(invoke("inspect", checkpoint).stdout).phase, "completed");
  assert.equal(invoke("export", checkpoint, file).status, 0);
  assert.equal(invoke("export", checkpoint, file).status, 1);
  assert.equal(readFileSync(file, "utf8"), renderMissionDashboard(checkpoint));
  if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o077, 0);
});

test("live dashboard refreshes from one checkpoint and never accepts writes", { timeout: 10000 }, async t => {
  const { run, checkpoint, read, write } = fixture(t);
  await run();
  const state = read();
  state.monitor.phase = "running";
  write(state);
  const server = spawn(process.execPath, [cli, "serve", checkpoint], { stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => server.kill());
  const lines = createInterface({ input: server.stdout });
  const [url] = await once(lines, "line");
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{48}$/);
  const page = await fetch(url);
  assert.equal(page.headers.get("cache-control"), "no-store");
  assert.match(page.headers.get("content-security-policy"), /frame-ancestors 'none'/);
  assert.match(await page.text(), /http-equiv="refresh"/);
  assert.doesNotMatch(await (await fetch(url + "?view=pause")).text(), /http-equiv="refresh"/);
  assert.equal((await fetch(new URL("/", url))).status, 404);
  assert.equal((await fetch(url, { method: "POST" })).status, 405);
  state.monitor.phase = "completed";
  write(state);
  const snapshot = await (await fetch(url + "?view=json")).json();
  assert.equal(snapshot.phase, "completed");
  assert.doesNotMatch(JSON.stringify(snapshot), secret);
  assert.doesNotMatch(await (await fetch(url)).text(), /http-equiv="refresh"/);
  state.runId = randomUUID();
  write(state);
  assert.equal((await fetch(url)).status, 409);
  write({});
  assert.equal((await fetch(url)).status, 503);
});
