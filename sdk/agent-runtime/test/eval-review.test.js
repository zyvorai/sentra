// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { Fabric, evaluateRun } from "../src/index.js";

const item = (name, passed = true, cost = 0) => ({ name, passed, cost, checks: [] });
const run = (results, changes = {}) => ({
  id: "current", eval_id: "suite", agent: "reader", agent_version: "v2",
  status: "done", total: results.length, results, ...changes,
});
const done = run([item("a"), item("b")]);
const started = { ...done, status: "running", results: [] };
function fixture(responses) {
  const calls = [];
  const client = new Fabric({ fetch: async (url, init) => {
    calls.push([init.method, url, init.body]);
    return Response.json(responses.shift());
  } });
  return { api: client.evals, calls };
}

test("nightly settings require an explicit boolean and use PATCH", async () => {
  const { api, calls } = fixture([{ nightly: false }]);
  await assert.rejects(api.setNightly("suite", 0), TypeError);
  assert.equal((await api.setNightly("suite", false)).nightly, false);
  assert.deepEqual(calls, [["PATCH", "http://127.0.0.1:9096/v1/evals/suite", '{"nightly":false}']]);
});

test("wait selects the exact run without starting another evaluation", async () => {
  const { api, calls } = fixture([{ items: [{ ...done, id: "other" }, started] }, { items: [done] }]);
  assert.deepEqual(await api.wait(started, { intervalMs: 0 }), done);
  assert.equal(await api.wait(done), done);
  assert.equal(calls.length, 2);
  for (const [method, url] of calls) {
    assert.equal(method, "GET");
    assert.equal(url, "http://127.0.0.1:9096/v1/eval-runs?eval_id=suite");
  }
});

test("wait never substitutes another run or version", async () => {
  for (const items of [[], [done, done], [{ ...done, agent_version: "other" }],
    [{ ...done, total: 3 }], [{ ...done, status: "invalid" }]]) {
    await assert.rejects(fixture([{ items }]).api.wait(started), /evaluation/);
  }
});

test("cancellation, bad options and polling limits do not mutate the remote run", async () => {
  const { api, calls } = fixture([{ items: [started] }, { items: [started] }]);
  await assert.rejects(api.wait(started, { signal: AbortSignal.abort() }), { name: "AbortError" });
  for (const options of [{ maxPolls: 0 }, { maxPolls: 1.5 }, { intervalMs: -1 }, { intervalMs: NaN }]) {
    await assert.rejects(api.wait(started, options), TypeError);
  }
  assert.equal(calls.length, 0);
  await assert.rejects(api.wait(started, { maxPolls: 2, intervalMs: 0 }), /poll limit/);
  assert.deepEqual(calls.map(c => c[0]), ["GET", "GET"]);
});

test("aborting during the polling delay interrupts the wait", async () => {
  const controller = new AbortController();
  const { api, calls } = fixture([{ items: [started] }]);
  const pending = api.wait(started, { signal: controller.signal, intervalMs: 60000 });
  setImmediate(() => controller.abort());
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(calls.length, 1);
});

test("compare by name when results are reordered and aggregate pass rate is unchanged", () => {
  const baseline = run([item("a"), item("b", false)], { id: "old", agent_version: "v1" });
  const candidate = run([item("b"), item("a", false)]);
  const report = evaluateRun(candidate, { baseline, minPassRate: 0.5 });
  assert.deepEqual(report.reasons, ["regressions"]);
  assert.deepEqual(report.regressions, ["a"]);
  assert.deepEqual(report.recovered, ["b"]);
  assert.ok(evaluateRun(candidate, { baseline, minPassRate: 0.5, maxRegressions: 1 }).ok);
});

test("different case sets cannot silently pass", () => {
  const report = evaluateRun(run([item("new")]), { baseline: run([item("old")], { id: "before" }) });
  assert.deepEqual(report.reasons, ["case_set_changed"]);
  assert.deepEqual(report.added, ["new"]);
  assert.deepEqual(report.removed, ["old"]);
});

test("reject incomplete runs, malformed cases and unrelated baselines", () => {
  for (const invalid of [started, run([]), { ...done, total: 3 }, run([item("a"), item("a")]),
    run([item("x", 1)]), run([item("x", true, Infinity)])]) {
    assert.throws(() => evaluateRun(invalid));
  }
  for (const baseline of [done, { ...done, id: "other", agent: "other" },
    { ...done, id: "other", eval_id: "unrelated" }]) {
    assert.throws(() => evaluateRun(done, { baseline }));
  }
});

test("cost boundaries, missing costs and case errors", () => {
  const candidate = run([item("a", true, 1), item("b")]);
  assert.ok(evaluateRun(candidate, { maxCost: 1 }).ok);
  assert.deepEqual(evaluateRun(candidate, { maxCost: 0 }).reasons, ["cost"]);
  delete candidate.results[1].cost;
  candidate.results[1].error = "private details";
  const report = evaluateRun(candidate, { maxCost: 5, minPassRate: 0 });
  assert.deepEqual(report.reasons, ["case_errors", "incomplete_cost"]);
  assert.equal(report.current.passed, 1);
  assert.doesNotMatch(JSON.stringify(report), /private/);
});

test("invalid thresholds cannot disable checks", () => {
  for (const options of [{ minPassRate: 90 }, { maxCost: -1 }, { maxRegressions: true }]) {
    assert.throws(() => evaluateRun(done, options));
  }
});
