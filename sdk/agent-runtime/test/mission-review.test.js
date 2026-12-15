// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { readMissionDecisions, runReviewedMission, summarizeMissionDecisions } from "@zyvor/sentra-agent/review";

const config = JSON.parse(readFileSync(new URL("../examples/mission-fixed.json", import.meta.url)));
const cli = fileURLToPath(new URL("../examples/mission-review.mjs", import.meta.url));

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "mission-review-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const checkpoint = join(dir, "run");
  const file = checkpoint + ".decisions";
  const sessions = new Map();
  const client = { baseUrl: "http://localhost:9096", sessions: {
    async get(id) { return sessions.get(id); },
    async create(req) {
      const session = { ...req, id: randomUUID(), async result() {
        return req.agent === config.reviewer ? { passed: true } : "secret answer";
      } };
      sessions.set(session.id, session);
      return session;
    },
  } };
  const run = (opts = {}, source = config) => runReviewedMission(client, source, {
    checkpoint, operator: "ops-1", approve: () => true, ...opts,
  });
  const read = expectedHead => readMissionDecisions(checkpoint, { expectedHead });
  return { run, read, file, checkpoint, sessions };
}

test("history records plan before dispatch and delivery before returning, without raw content", async t => {
  const { run, read, file, checkpoint } = fixture(t);
  const result = await run({ onProgress() { assert.equal(read().entries[0].outcome, "approved"); } });
  const data = read();
  assert.equal(data.runId, result.runId);
  assert.equal(statSync(file).mode & 0o077, 0);
  assert.deepEqual(data.entries.map(e => e.phase), ["plan", "delivery"]);
  assert.equal(data.entries[1].previous, data.entries[0].hash);
  assert.equal(data.head, data.entries[1].hash);
  assert.equal(data.counts.approved, 2);
  assert.doesNotMatch(readFileSync(file, "utf8"), /secret answer|migration|objective|instruction|capability/);
  assert.doesNotMatch(readFileSync(checkpoint, "utf8"), /ops-1|requestDigest/);
});

test("previous approvals cannot bypass fresh review, including review after a decline", async t => {
  const { run, read, sessions } = fixture(t);
  await run();
  const expectedHead = read().head;
  const declined = await run({ resume: true, operator: "ops-2", expectedHead, approve: () => "yes" });
  assert.equal(declined.status, "declined");
  assert.deepEqual(declined.tasks, []);
  await run({ resume: true, expectedHead });
  const history = read(expectedHead);
  assert.equal(history.invocations, 3);
  assert.equal(history.entries[2].operator, "ops-2");
  assert.equal(history.entries[2].outcome, "declined");
  assert.equal(history.entries[0].requestDigest, history.entries[3].requestDigest);
  assert.equal(sessions.size, 6);
});

test("failed and cancelled callbacks are separate outcomes and errors stay private", async t => {
  const { run, read, file, sessions } = fixture(t);
  await assert.rejects(run({ approve() { throw Error("sensitive detail"); } }), /sensitive/);
  const controller = new AbortController();
  await assert.rejects(run({ resume: true, signal: controller.signal, approve() {
    controller.abort();
    return true;
  } }), /abort/i);
  assert.deepEqual(read().entries.map(e => e.outcome), ["error", "cancelled"]);
  assert.doesNotMatch(readFileSync(file, "utf8"), /sensitive/);
  assert.equal(sessions.size, 0);
});

test("changed records, unexpected metadata and truncation past a trusted hash fail verification", async t => {
  const { run, read, file } = fixture(t);
  await run();
  const { head } = read();
  const original = JSON.parse(readFileSync(file));
  for (const change of [e => { e.operator = "other"; }, e => { e.secret = "unsafe"; },
    e => { e.outcome = "declined"; }]) {
    const data = structuredClone(original);
    change(data.entries[0]);
    writeFileSync(file, JSON.stringify(data));
    assert.throws(() => read(), /invalid/);
    await assert.rejects(run({ resume: true }), /invalid/);
  }
  original.entries.pop();
  writeFileSync(file, JSON.stringify(original));
  assert.throws(() => read(head), /trusted/);
  await assert.rejects(run({ resume: true, expectedHead: head }), /trusted/);
  chmodSync(file, 0o644);
  assert.throws(() => read(), /private/);
});

test("a stale or substituted journal cannot release delivery output", async t => {
  const a = fixture(t), b = fixture(t);
  await b.run();
  await assert.rejects(a.run({ approve(req) {
    if (req.phase === "delivery") writeFileSync(a.file, readFileSync(b.file));
    return true;
  } }), /trusted|changed/);
  assert.throws(() => a.read(), /another mission/);
});

test("journal collision and concurrent writers fail before creating sessions", async t => {
  const { run, sessions, file } = fixture(t);
  await assert.rejects(run({ operator: "<invalid>" }), /label/);
  writeFileSync(file, "keep", { mode: 0o600 });
  await assert.rejects(run(), /exists/);
  assert.equal(readFileSync(file, "utf8"), "keep");
  rmSync(file);
  await run({ approve: async () => {
    await assert.rejects(run({ resume: true }), { code: "EEXIST" });
    return false;
  } });
  assert.equal(sessions.size, 0);
});

test("offline CLI verifies the head and aggregates distinct missions by operator", async t => {
  const a = fixture(t), b = fixture(t);
  await a.run();
  await b.run({ operator: "ops-2", approve: () => false });
  const paths = [a.checkpoint, b.checkpoint];
  const report = summarizeMissionDecisions(paths);
  assert.equal(report.missions.length, 2);
  assert.equal(report.operators[0].approved, 2);
  assert.equal(report.operators[1].declined, 1);
  assert.throws(() => summarizeMissionDecisions([a.checkpoint, a.checkpoint]), /duplicate/);
  const invoke = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
  assert.deepEqual(JSON.parse(invoke("summary", ...paths).stdout), report);
  assert.deepEqual(JSON.parse(invoke("history", a.checkpoint, a.read().head).stdout), a.read());
  assert.equal(invoke("history", a.checkpoint, b.read().head).status, 2);
});
