// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { compareWorkflows } from "@zyvor/sentra-agent/workflow";

const step = (id, agent = id, needs = [], collect = []) =>
  ({ id, agent, needs, collect, user_id: "private-owner" });
const baseline = { steps: [
  step("end", "publisher", ["a", "b"], ["a"]),
  step("a", "editor", ["root"]), step("b", "editor", ["root"]), step("root", "reader"),
] };

test("identify changed inputs and deduplicate downstream impact through a diamond", () => {
  const next = structuredClone(baseline);
  next.steps[3].input = { secret: "private-payload" };
  const report = compareWorkflows(baseline, next, { limits: { affected: 3, modified: 1 } });
  assert.deepEqual(report.modified, [{ id: "root", fields: ["input"] }]);
  assert.deepEqual(report.affected.map(row => row.id), ["end", "a", "b", "root"]);
  assert.deepEqual(report.affected[0].causes, ["root"]);
  assert.deepEqual(report.violations, [{ metric: "affected", actual: 4, maximum: 3 }]);
  assert.doesNotMatch(JSON.stringify(report), /private-|secret/);
});

test("trace new cross-agent paths, indirect owners and removed paths", () => {
  const next = structuredClone(baseline);
  next.steps[1].collect.push("root");
  next.steps[3].user_id = "private-other";
  const diff = compareWorkflows(baseline, next, { limits: { newTransfers: 0, newUserBoundaries: 0 } });
  assert.equal(diff.passed, false);
  assert.deepEqual(diff.newTransfers.map(t => [t.source, t.target, t.direct]),
    [["root", "a", true], ["root", "end", false]]);
  assert.equal(diff.newUserBoundaries.length, 2);
  assert.doesNotMatch(JSON.stringify(diff), /private-/);
  const reverse = compareWorkflows(next, baseline);
  assert.deepEqual(reverse.removedTransfers, diff.newTransfers);
  assert.deepEqual(reverse.clearedUserBoundaries, diff.newUserBoundaries);
});

test("deployment changes propagate without exposing digests and replacement cannot hide pin loss", () => {
  const original = { ...baseline, digests: { publisher: "a".repeat(64), editor: "b".repeat(64),
    reader: "c".repeat(64) } };
  const changed = structuredClone(original);
  changed.digests.editor = "d".repeat(64);
  const report = compareWorkflows(original, changed);
  assert.deepEqual(report.pins, [{ agent: "editor", change: "changed" }]);
  assert.deepEqual(report.affected[0].causes, ["a", "b"]);
  assert.doesNotMatch(JSON.stringify(report), /[a-f]{64}/);
  const removed = compareWorkflows(original, { steps: [step("new")] }, { limits: { lostPins: 0 } });
  assert.equal(removed.passed, false);
  assert.equal(removed.totals.lostPins, 1);
});

test("use shared durations for retained steps and independent durations for additions and removals", () => {
  const before = { steps: [step("first"), step("old")] };
  const after = { steps: [step("new"), step("first")] };
  const report = compareWorkflows(before, after,
    { durations: { first: 1, old: 2, new: 5 }, limits: { extraElapsed: 3 } });
  assert.equal(report.passed, true);
  assert.deepEqual(report.added, ["new"]);
  assert.deepEqual(report.removed, ["old"]);
  assert.deepEqual(report.modified, []);
  assert.equal(report.totals.extraElapsed, 3);
  assert.deepEqual(report.after.criticalPath, ["new"]);
});

test("detect order and per-agent slot changes and ignore JSON key order", () => {
  const first = { ...step("first", "constructor"), input: { a: 1, b: 2 } };
  const second = step("second", "constructor");
  const before = { steps: [first, second] };
  const after = { steps: [second, { ...first, input: { b: 2, a: 1 } }], agentLimits: { constructor: 1 } };
  const report = compareWorkflows(before, after);
  assert.deepEqual(report.modified[1].fields, ["order", "capacity"]);
  assert.equal(report.after.elapsed, 2);
  assert.equal(report.before.peak, 2);
  assert.equal(report.totals.extraPeak, 0);
  assert.equal(compareWorkflows(after, before, { limits: { extraPeak: 0 } }).passed, false);
});

test("reject invalid graphs or settings and leave source objects untouched", () => {
  const snapshot = structuredClone(baseline);
  for (const options of [null, { durations: { missing: 2 } }, { limits: { typo: 1 } },
    { limits: { added: -1 } }, { durations: { root: 0 } }, { limits: [] }]) {
    assert.throws(() => compareWorkflows(baseline, baseline, options), TypeError);
  }
  assert.throws(() => compareWorkflows(baseline, { steps: [step("x", "x", ["x"])] }), /cycle/);
  assert.deepEqual(compareWorkflows(baseline, baseline).affected, []);
  assert.deepEqual(baseline, snapshot);
});
