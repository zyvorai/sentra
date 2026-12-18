// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { retryWorkflow, runWorkflow, workflowStatus, workflowHistory } from "@zyvor/sentra-agent/workflow";

const step = (id, needs = []) => ({ id, agent: "worker", needs, collect: needs });
const plan = { steps: [
  step("publish", ["join"]), step("join", ["left", "right"]),
  step("left", ["source"]), step("right", ["source"]), step("source"),
] };
const policy = { maxActive: 2 };

async function fixture(t, failures = { left: "failed", right: "cancelled" }) {
  const dir = mkdtempSync(join(tmpdir(), "workflow-retry-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const checkpoint = join(dir, "original.json"), destination = join(dir, "next.json");
  const calls = [];
  const client = { baseUrl: "http://localhost", sessions: {
    async create(request) {
      calls.push(request);
      const key = request.request_id.split(":").at(-1);
      const outcome = failures[key] ?? "result";
      return { ...request, id: "session-" + calls.length, async *events() {
        yield { kind: "session." + outcome, data: "private-" + key };
      } };
    },
  } };
  const original = await runWorkflow(client, plan, { checkpoint, policy });
  for (const id of Object.keys(failures)) delete failures[id];
  const retry = options => retryWorkflow(client, plan, { checkpoint, policy, ...options });
  const resume = path => runWorkflow(client, plan, { checkpoint: path, policy, resume: true });
  return { checkpoint, destination, calls, original, retry, resume };
}

test("default retries leave cancellations and their descendants blocked", async t => {
  const { checkpoint, destination, calls, original, retry, resume } = await fixture(t);
  const before = readFileSync(checkpoint);
  const preview = retry();
  assert.equal(preview.sessions, 1);
  assert.deepEqual(preview.rows.map(row => row.action), ["blocked", "blocked", "retry", "retain", "reuse"]);
  assert.deepEqual(preview.rows[0].causes, ["right"]);
  assert.doesNotMatch(JSON.stringify(preview), /private-|session-/);
  const report = retry({ destination });
  assert.equal(calls.length, 3);
  assert.notEqual(report.runId, original.runId);
  assert.equal(workflowStatus(destination).parentRunId, original.runId);
  if (process.platform !== "win32") assert.equal(statSync(destination).mode & 0o077, 0);
  const next = await resume(destination);
  assert.equal(calls.length, 4);
  assert.equal(calls[3].request_id, "workflow:" + report.runId + ":left");
  assert.deepEqual(calls[3].input.results, { source: "private-source" });
  assert.deepEqual(next.jobs[1].blockedBy, ["right"]);
  assert.deepEqual(readFileSync(checkpoint), before);

  const final = destination + ".final";
  const third = retry({ checkpoint: destination, destination: final, steps: ["right"] });
  assert.equal(third.sessions, 3);
  assert.equal(third.parentRunId, report.runId);
  assert.ok((await resume(final)).jobs.every(job => job.status === "completed"));
  assert.equal(calls.length, 7);
  assert.deepEqual(calls[5].input.results, { left: "private-left", right: "private-right" });
  await resume(final);
  assert.equal(calls.length, 7);
});

test("retry all failed and expired steps once through a shared join", async t => {
  const { retry, resume, destination } = await fixture(t, { left: "expired", right: "failed" });
  const report = retry({ destination });
  assert.equal(report.sessions, 4);
  assert.deepEqual(report.rows.map(row => row.action), ["unblock", "unblock", "retry", "retry", "reuse"]);
  assert.throws(() => retry({ checkpoint: destination }), /finish or reconcile/);
  await resume(destination);
  assert.equal(retry({ checkpoint: destination }).sessions, 0);
  assert.throws(() => retry({ checkpoint: destination, destination: destination + ".other" }), /no steps/);
});

test("reject changed policies, duplicate selections, stale locks and existing destinations", async t => {
  const { retry, checkpoint, destination } = await fixture(t);
  assert.throws(() => retry({ policy: undefined }), /policy mismatch/);
  assert.throws(() => retry({ policy: { maxActive: 1 } }), /policy mismatch/);
  for (const steps of [["left", "left"], ["source"], ["missing"], ["join"], "left"]) {
    assert.throws(() => retry({ steps }), /select unique/);
  }
  assert.throws(() => retry({ destination: checkpoint }), /separate/);
  for (const path of [checkpoint, destination]) {
    writeFileSync(path + ".lock", "busy");
    assert.throws(() => retry({ destination }), { code: "EEXIST" });
    rmSync(path + ".lock");
  }
  writeFileSync(destination, "existing");
  assert.throws(() => retry({ destination }), { code: "EEXIST" });
  assert.equal(readFileSync(destination, "utf8"), "existing");
});

test("reject missing saved results and inconsistent terminal dependencies", async t => {
  const { checkpoint, retry } = await fixture(t);
  const state = JSON.parse(readFileSync(checkpoint, "utf8"));
  state.jobs[0].status = "failed";
  writeFileSync(checkpoint, JSON.stringify(state));
  assert.throws(() => retry(), /inconsistent/);
  state.jobs[0].status = "skipped";
  delete state.jobs[4].value;
  writeFileSync(checkpoint, JSON.stringify(state));
  assert.throws(() => retry(), /missing completed/);
});

test("history counts original sessions once across chained retries and hides saved values", async t => {
  const { retry, checkpoint, destination, resume, original } = await fixture(t);
  retry({ destination });
  await resume(destination);
  const last = destination + ".last";
  retry({ checkpoint: destination, destination: last, steps: ["right"] });
  await resume(last);
  const paths = [last, checkpoint, destination];
  const report = workflowHistory(paths, { sessions: 7, retries: 2, branches: 1 });
  assert.equal(report.rootRunId, original.runId);
  assert.equal(report.guarded, true);
  assert.equal(report.passed, true);
  assert.deepEqual(report.totals, {
    sessions: 7, retries: 2, recovered: 2, failed: 2, unconfirmed: 0, reused: 3,
    branches: 1, overlaps: 0,
  });
  assert.equal(report.runs[1].retained, 1);
  assert.equal(report.runs[2].completed, 5);
  assert.equal(report.agents[0].sessions, 7);
  assert.doesNotMatch(JSON.stringify(report), /private-|session-|original.json|fingerprint|policyHash/);
  assert.deepEqual(workflowHistory(paths.reverse()), report);
});

test("history separates sibling executions from shared results and gates overlap", async t => {
  const { retry, checkpoint, destination, resume, original } = await fixture(t);
  const other = destination + ".other";
  const a = retry({ destination }), b = retry({ destination: other });
  assert.equal(workflowHistory([checkpoint, destination, other]).totals.sessions, 3);
  await resume(destination);
  await resume(other);
  const report = workflowHistory([other, destination, checkpoint],
    { branches: 1, overlaps: 0, retries: 1, sessions: 4 });
  assert.equal(report.passed, false);
  assert.deepEqual(report.overlaps, [{
    parentRunId: original.runId, step: "left", runs: [a.runId, b.runId].sort(),
  }]);
  assert.equal(report.totals.sessions, 5);
  assert.equal(report.totals.reused, 2);
  assert.deepEqual(report.violations.map(v => v.metric), ["sessions", "retries", "branches", "overlaps"]);
});

test("history rejects missing parents, mixed policy, duplicate identities and modified reuse", async t => {
  const { retry, checkpoint, destination } = await fixture(t);
  retry({ destination });
  assert.throws(() => workflowHistory([destination]), /inconsistent/);
  assert.throws(() => workflowHistory([checkpoint, checkpoint]), /inconsistent/);
  const before = readFileSync(destination, "utf8");
  for (const mutate of [
    state => { state.parentRunId = state.runId; },
    state => { state.fingerprint = "b".repeat(64); },
    state => { delete state.policyHash; },
    state => { state.jobs[4].value = "changed"; },
    state => { state.jobs[4].sessionId = "replacement"; },
    state => { state.jobs[0].id = "wrong"; },
    state => { state.jobs[2].status = "running"; state.jobs[2].sessionId = state.jobs[4].sessionId; },
  ]) {
    const state = JSON.parse(before);
    mutate(state);
    writeFileSync(destination, JSON.stringify(state));
    assert.throws(() => workflowHistory([checkpoint, destination]), /inconsistent/);
  }
  for (const limits of [{ retries: -1 }, { sessions: 1.5 }, { unknown: 0 }, null, []]) {
    assert.throws(() => workflowHistory([checkpoint], limits), TypeError);
  }
});

test("history separates unconfirmed admissions from known executions", async t => {
  const { retry, checkpoint, destination } = await fixture(t);
  retry({ destination });
  const state = JSON.parse(readFileSync(destination, "utf8"));
  state.jobs[2].status = "starting";
  writeFileSync(destination, JSON.stringify(state));
  const report = workflowHistory([checkpoint, destination], { unconfirmed: 0 });
  assert.equal(report.totals.sessions, 3);
  assert.equal(report.runs[1].pending, 1);
  assert.deepEqual(report.violations, [{ metric: "unconfirmed", actual: 1, maximum: 0 }]);
});
