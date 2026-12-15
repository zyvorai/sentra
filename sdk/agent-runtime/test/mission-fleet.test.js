// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { missionFleet, renderMissionFleet, runMission } from "@zyvor/sentra-agent/workflow";

const cli = fileURLToPath(new URL("../examples/mission-fleet.mjs", import.meta.url));
const policy = fileURLToPath(new URL("../examples/mission-fleet-policy.json", import.meta.url));
const now = Date.parse("2026-01-01T12:00:00Z");

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "fleet-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  function checkpoint(phase, fields = {}, jobs = []) {
    const path = join(dir, randomUUID());
    writeFileSync(path, JSON.stringify({ version: 1, kind: "mission", runId: randomUUID(), jobs,
      monitor: { phase, tasks: [], reviewer: "review", limit: 32, maximum: null,
        updatedAt: new Date(now - 900000).toISOString(), ...fields } }), { mode: 0o600 });
    return path;
  }
  return { dir, checkpoint };
}

const task = (id, status, layer = 1, needs = []) => ({
  id, status, layer, needs, agent: "worker", capability: "draft", collect: [], rounds: 1,
});
const spend = (currency, spentMicros) => ({
  currency, spentMicros, reservedMicros: 0, reserveMicros: 5, limitMicros: 100, reason: null,
});
const job = (id, status) => ({ id, status, sessionId: randomUUID(), agent: "worker" });

test("real mission checkpoint traces a rejected diamond once and excludes session content", async t => {
  const { dir } = fixture(t);
  const checkpoint = join(dir, "private-file");
  const sessions = [];
  const api = { baseUrl: "http://localhost:9096", sessions: {
    async create(req) {
      const id = randomUUID();
      sessions.push(id);
      return { ...req, id, async result() {
        return req.agent === "review" ? { passed: false, feedback: "secret feedback" } : "secret worker answer";
      } };
    },
  } };
  const config = {
    objective: "secret objective", reviewer: "review", maxRevisions: 0,
    workers: [{ agent: "worker", capabilities: ["draft"] }],
    tasks: [["a", []], ["b", ["a"]], ["c", ["a"]], ["d", ["b", "c"]]].map(([id, needs]) =>
      ({ id, needs, capability: "draft", instruction: "secret instruction" })),
  };
  await runMission(api, config, { checkpoint, approve: () => true });
  const before = readFileSync(checkpoint);
  const data = missionFleet([checkpoint]);
  assert.equal(data.totals.blocked, 3);
  assert.equal(data.totals.rejected, 1);
  assert.equal(data.totals.waiting, 0);
  assert.deepEqual(data.missions[0].blockers, [{ taskId: "a", cause: "rejected", blocked: ["b", "c", "d"] }]);
  const html = renderMissionFleet([checkpoint]);
  assert.match(html, /b, c, d/);
  const output = JSON.stringify(data) + html;
  assert.doesNotMatch(output, /secret|private-file|<script|http-equiv="refresh"/i);
  for (const id of sessions) assert.ok(!output.includes(id));
  assert.deepEqual(readFileSync(checkpoint), before);
});

test("review queues count missions once and age only active checkpoints", t => {
  const { checkpoint } = fixture(t);
  const paths = [checkpoint("plan_review"), checkpoint("running", {
    tasks: [task("a", "awaiting_handoff"), task("b", "awaiting_handoff")],
  }), checkpoint("interrupted"), checkpoint("completed", { tasks: [task("a", "accepted")] }),
  checkpoint("planning", { updatedAt: new Date(now + 1).toISOString() })];
  const report = missionFleet(paths, { now });
  assert.equal(report.totals.stale, 2);
  assert.equal(report.totals.waiting, 2);
  assert.equal(report.totals.incomplete, 4);
  assert.equal(report.missions.at(-1).phase, "completed");
  assert.ok(report.missions.some(m => m.flags.includes("clock_skew")));
  assert.deepEqual(report.missions.find(m => m.phase === "running").pendingHandoffs, ["a", "b"]);
  assert.equal(missionFleet(paths, { now, staleAfterMs: 900001 }).totals.stale, 0);
});

test("distinct causes share a descendant without inflating fleet totals", t => {
  const { checkpoint } = fixture(t);
  const file = checkpoint("needs_review", { tasks: [
    task("both", "blocked", 2, ["a", "b"]), task("a", "failed"), task("b", "withheld"),
  ] });
  const data = missionFleet([file], { thresholds: { blocked: 1, withheld: 0 } });
  assert.deepEqual(data.violations, [{ metric: "withheld", actual: 1, maximum: 0 }]);
  assert.deepEqual(data.missions[0].blockers.map(b => b.blocked), [["both"], ["both"]]);
});

test("spending remains separated by currency and excludes unguarded runs", t => {
  const { checkpoint } = fixture(t);
  const data = missionFleet([checkpoint("budget_paused", { spend: spend("USD", 120) }),
    checkpoint("running", { spend: spend("INR", 50) }), checkpoint("funded", { spend: spend("USD", 20) }),
    checkpoint("declined")], { thresholds: { overBudget: 0, paused: 1 } });
  assert.deepEqual(data.currencies.map(c => [c.currency, c.spentMicros]), [["INR", 50], ["USD", 140]]);
  assert.equal(data.totals.unguarded, 1);
  assert.equal(data.totals.paused, 1);
  assert.equal(data.violations[0].metric, "overBudget");
  const file = () => checkpoint("running", { spend: spend("USD", Number.MAX_SAFE_INTEGER) });
  assert.throws(() => missionFleet([file(), file()]), /range/);
});

test("deployment reports distinguish role, failed sessions, retries and revisions", t => {
  const { checkpoint } = fixture(t);
  const data = missionFleet([checkpoint("running", {}, [
    job("worker:a:0", "failed"), job("worker:a:0:1", "completed"), job("worker:a:1", "running"),
    job("reviewer:a:0", "completed"),
  ])]);
  assert.equal(data.deployments.length, 2);
  assert.equal(data.deployments[0].failed, 1);
  assert.equal(data.deployments[0].unresolved, 1);
  assert.equal(data.deployments[0].retries, 1);
  assert.equal(data.totals.revisions, 1);
  assert.equal(data.totals.failed, 0);
});

test("invalid inputs cannot pass a CI check or inject HTML", t => {
  const { checkpoint } = fixture(t);
  const path = checkpoint("planning");
  assert.throws(() => missionFleet([path, path]), /duplicate/);
  assert.throws(() => missionFleet([]), /checkpoints/);
  for (const options of [{ thresholds: { failure: 1 } }, { thresholds: { failed: -1 } },
    { staleAfterMs: 0 }, { typo: 1 }, { now: NaN }]) assert.throws(() => missionFleet([path], options));
  assert.throws(() => renderMissionFleet([checkpoint("running", { tasks: [task("<script>", "accepted")] })]));
  assert.throws(() => missionFleet([checkpoint("completed")]), /inconsistent/);
  assert.throws(() => missionFleet([checkpoint("needs_review", { tasks: [task("x", "blocked")] })]), /cause/);
  const record = job("worker:a:0", "completed");
  assert.throws(() => missionFleet([checkpoint("running", {}, [record, record])]), /duplicate/);
});

test("CLI distinguishes CI violations, invalid inputs and private exclusive export", t => {
  const { checkpoint, dir } = fixture(t);
  const path = checkpoint("interrupted"), target = join(dir, "report.html");
  const invoke = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
  const check = invoke("check", policy, path);
  assert.equal(check.status, 3, check.stderr);
  assert.equal(JSON.parse(check.stdout).violations[0].metric, "incomplete");
  assert.equal(invoke("check", policy, checkpoint("completed", { tasks: [task("x", "accepted")] })).status, 0);
  assert.equal(invoke("check", path, path).status, 2);
  assert.equal(invoke("export", target, path).status, 0);
  assert.equal(statSync(target).mode & 0o077, 0);
  assert.equal(invoke("export", target, path).status, 2);
});
