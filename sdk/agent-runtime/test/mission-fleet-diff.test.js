// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { captureMissionFleet, compareMissionFleet } from "@zyvor/sentra-agent/workflow";

const cli = fileURLToPath(new URL("../examples/mission-fleet-diff.mjs", import.meta.url));
const policy = fileURLToPath(new URL("../examples/mission-fleet-diff-policy.json", import.meta.url));
const start = Date.parse("2026-01-01T00:00:00Z");
const task = (id, status, needs = []) => ({
  id, status, layer: needs.length ? 2 : 1, needs, collect: [], rounds: 1, agent: "private-agent", capability: "draft",
});
const spend = (currency, spentMicros) => ({
  currency, spentMicros, limitMicros: 100, reserveMicros: 10, reservedMicros: 0, reason: null,
});

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "private-fleet-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ids = new Map();
  function write(name, phase, tasks = [], fields = {}, jobs = []) {
    if (!ids.has(name)) ids.set(name, randomUUID());
    const file = join(dir, name);
    writeFileSync(file, JSON.stringify({
      version: 1, kind: "mission", runId: ids.get(name), jobs, secret: "private input",
      monitor: { phase, tasks, reviewer: "review", limit: 30, maximum: null,
        updatedAt: new Date(start).toISOString(), ...fields },
    }), { mode: 0o600 });
    return file;
  }
  const snap = (...paths) => captureMissionFleet(paths, { now: start });
  return { dir, write, snap };
}

test("a new failure is visible when another run recovers and total failures stay equal", t => {
  const { write, snap } = fixture(t);
  const a = write("a", "needs_review", [task("draft", "failed")]);
  const b = write("b", "running");
  const before = snap(a, b);
  assert.deepEqual(before, snap(b, a));
  write("a", "completed", [task("draft", "accepted")]);
  write("b", "needs_review", [task("other", "failed")]);
  const report = compareMissionFleet(before, snap(a, b), { thresholds: { newFailed: 0 } });
  assert.equal(report.totals.recovered, 1);
  assert.equal(report.totals.completed, 1);
  assert.equal(report.totals.newFailed, 1);
  assert.deepEqual(report.violations, [{ metric: "newFailed", actual: 1, maximum: 0 }]);
  assert.ok(report.changes.some(c => c.cleared.includes("failed:draft")));
  assert.ok(report.changes.some(c => c.opened.includes("failed:other")));
});

test("removed missions never count as recovered and new missions surface open issues", t => {
  const { write, snap } = fixture(t);
  const before = snap(write("old", "interrupted"));
  const after = snap(write("new", "budget_paused", [], { spend: spend("USD", 110) }));
  const report = compareMissionFleet(before, after, { thresholds: { missing: 0, added: 1, newOverBudget: 0 } });
  assert.equal(report.totals.matched, 0);
  assert.equal(report.totals.recovered, 0);
  assert.equal(report.totals.newPaused, 1);
  assert.equal(report.violations.length, 2);
  assert.deepEqual(report.spending, []);
  assert.deepEqual(report.changes.find(c => c.kind === "missing").cleared, []);
});

test("matched signals count distinct blocked tasks and detect changed sources", t => {
  const { write, snap } = fixture(t);
  const a = write("a", "needs_review", [task("a", "rejected")]);
  const before = snap(a);
  write("a", "needs_review", [task("a", "rejected"), task("b", "withheld"),
    task("c", "blocked", ["a", "b"]), task("d", "blocked", ["a"])]);
  const after = snap(a);
  const { totals } = compareMissionFleet(before, after);
  assert.equal(totals.newBlocked, 2);
  assert.equal(totals.newWithheld, 1);
  assert.equal(totals.newRejected, 0);
  assert.deepEqual(compareMissionFleet(after, after).changes, []);
});

test("staleness crosses the boundary with no checkpoint write and handoffs retain task identity", t => {
  const { write, snap } = fixture(t);
  const file = write("a", "running", [task("a", "awaiting_handoff")]);
  const before = snap(file);
  const current = captureMissionFleet([file], { now: start + 900000 });
  const report = compareMissionFleet(before, current);
  assert.equal(report.totals.newStale, 1);
  assert.equal(report.totals.newWaiting, 0);
  write("a", "running", [task("b", "awaiting_handoff"), task("c", "awaiting_handoff")]);
  const next = compareMissionFleet(before, snap(file));
  assert.equal(next.totals.newWaiting, 1);
  assert.deepEqual(next.changes[0].cleared, ["handoff:a"]);
});

test("only matched counters contribute activity and currency totals", t => {
  const { write, snap } = fixture(t);
  const a = write("a", "running", [], { spend: spend("USD", 10) });
  const b = write("b", "running", [], { spend: spend("INR", 20) });
  const before = snap(a, b);
  const jobs = ["worker:x:0", "worker:x:0:1", "worker:x:1"].map(id =>
    ({ id, agent: "private-agent", sessionId: randomUUID(), status: "completed" }));
  write("a", "running", [], { spend: spend("USD", 14) }, jobs);
  write("b", "running", [], { spend: spend("INR", 29) });
  const after = snap(a, b);
  const report = compareMissionFleet(before, after);
  assert.deepEqual(report.spending, [{ currency: "INR", spentMicros: 9 }, { currency: "USD", spentMicros: 4 }]);
  assert.equal(report.totals.newRetries, 1);
  assert.equal(report.totals.newRevisions, 1);
  assert.doesNotMatch(JSON.stringify(after), /private|sessionId|reviewer/);
  assert.throws(() => compareMissionFleet(after, before), /backwards/);
  write("a", "running", [], { spend: spend("EUR", 1) });
  assert.throws(() => compareMissionFleet(before, snap(a, b)), /currency/);
});

test("rejects changed snapshots, untrusted baselines, stale captures and policy mistakes", t => {
  const { write, snap } = fixture(t);
  const file = write("a", "running");
  const a = snap(file);
  const b = captureMissionFleet([file], { now: start + 50 });
  const stale = captureMissionFleet([file], { now: Date.now() - 60000 });
  assert.throws(() => compareMissionFleet(stale, stale, { maxCurrentAgeMs: 500 }), /expired/);
  assert.throws(() => compareMissionFleet(a, b, { maxAgeMs: 49 }), /too old/);
  assert.throws(() => compareMissionFleet(b, a), /order/);
  assert.throws(() => compareMissionFleet(a, b, { expectedHash: b.hash }), /unexpected/);
  assert.throws(() => compareMissionFleet(a, b, { thresholds: { missing: -1 } }));
  assert.throws(() => compareMissionFleet(a, b, { thresholds: { stale: 0 } }));
  assert.throws(() => compareMissionFleet(a, captureMissionFleet([file], { staleAfterMs: 5 })), /settings/);
  b.runs[0].phase = "interrupted";
  assert.throws(() => compareMissionFleet(a, b), /checksum/);
});

test("CLI captures private files exclusively and separates threshold and verification failures", t => {
  const { dir, write } = fixture(t);
  const file = write("a", "running", [], { updatedAt: new Date().toISOString() });
  const before = join(dir, "baseline"), after = join(dir, "current");
  const invoke = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
  assert.equal(invoke("capture", before, file).status, 0);
  assert.equal(statSync(before).mode & 0o077, 0);
  assert.equal(invoke("capture", before, file).status, 2);
  write("a", "needs_review", [task("bad", "failed")], { updatedAt: new Date().toISOString() });
  assert.equal(invoke("capture", after, file).status, 0);
  assert.equal(invoke("diff", before, after).status, 0);
  const gated = invoke("gate", policy, before, after);
  assert.equal(gated.status, 3, gated.stderr);
  assert.equal(JSON.parse(gated.stdout).violations[0].metric, "newFailed");
  const edited = JSON.parse(readFileSync(before));
  edited.hash = "";
  writeFileSync(before, JSON.stringify(edited));
  assert.equal(invoke("gate", policy, before, after).status, 2);
});
