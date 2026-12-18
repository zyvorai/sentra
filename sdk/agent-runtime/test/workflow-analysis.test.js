// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { analyzeWorkflow } from "@zyvor/sentra-agent/workflow";

const step = (id, agent, needs = [], collect = []) => ({ id, agent, needs, collect });
const plan = { concurrency: 2, agentLimits: { read: 1 }, steps: [
  step("a", "read"), { ...step("b", "read"), priority: 5 }, step("c", "check"),
  step("d", "send", ["a", "c"], ["a"]),
] };

test("priority, agent limits, queue delay and critical path are distinct", () => {
  const result = analyzeWorkflow(plan, { durations: { a: 3, b: 2, c: 4, d: 2 } });
  assert.deepEqual(result.timeline.map(t => [t.id, t.start, t.end, t.wait]),
    [["b", 0, 2, 0], ["c", 0, 4, 0], ["a", 2, 5, 2], ["d", 5, 7, 0]]);
  assert.deepEqual(result.criticalPath, ["c", "d"]);
  assert.equal(result.criticalDuration, 6);
  assert.equal(result.lowerBound, 6);
  assert.equal(result.elapsed, 7);
  assert.equal(result.work, 11);
  assert.equal(result.peak, 2);
  assert.deepEqual(result.agents[0], { agent: "read", slots: 1, work: 5, peak: 1, wait: 2 });
  assert.equal(result.passed, true);
});

test("simultaneous completions release all slots before a higher priority join", () => {
  const steps = [step("x", "a"), step("y", "a"), step("z", "b"),
    { ...step("join", "b", ["x", "y"]), priority: 1 }];
  const report = analyzeWorkflow({ steps, concurrency: 2, agentLimits: { b: 1 } });
  assert.deepEqual(report.timeline.map(t => t.id), ["x", "y", "join", "z"]);
  assert.equal(report.timeline.at(-1).wait, 2);
});

test("deduplicate indirect origins across a diamond and ignore pure ordering", () => {
  const steps = [step("publish", "web", ["l", "r", "gate"], ["l", "r"]),
    step("l", "edit", ["raw"], ["raw"]), step("r", "edit", ["raw"], ["raw"]),
    step("raw", "store"), step("gate", "audit")];
  const report = analyzeWorkflow({ steps }, { allowTransfers: [["store", "edit"], ["edit", "web"]] });
  assert.deepEqual(report.violations, [{ kind: "transfer", source: "raw", target: "publish" }]);
  assert.equal(report.transfers.length, 5);
  assert.equal(report.transfers.find(row => !row.allowed).direct, false);
  assert.equal(report.passed, false);
});

test("same-agent forwarding preserves origins and treats special names as data", () => {
  const steps = [step("constructor", "__proto__"), step("mid", "__proto__", ["constructor"], ["constructor"]),
    step("end", "other", ["mid"], ["mid"])];
  const result = analyzeWorkflow({ steps }, { allowTransfers: [], durations: { constructor: 2 } });
  assert.deepEqual(result.violations.map(v => v.source), ["mid", "constructor"]);
  assert.equal(result.elapsed, 4);
});

test("threshold equality passes and reports omit private plan data", () => {
  const digest = "a".repeat(64);
  const steps = [{ id: "x", agent: "one", input: "secret", user_id: "private" }];
  const result = analyzeWorkflow({ steps, digests: { one: digest } },
    { maxElapsed: 1, maxPeak: 1, requirePins: true });
  assert.equal(result.passed, true);
  assert.doesNotMatch(JSON.stringify(result), /secret|private|aaaaa/);
  assert.deepEqual(analyzeWorkflow({ steps }, { maxElapsed: 0, maxPeak: 0, requirePins: true }).violations,
    [{ kind: "unpinned" }, { kind: "elapsed", limit: 0, actual: 1 }, { kind: "peak", limit: 0, actual: 1 }]);
});

test("reject invalid policy and unsafe cumulative times", () => {
  for (const options of [null, { unexpected: 1 }, { maxPeak: -1 }, { maxElapsed: 1.5 },
    { requirePins: "false" }, { durations: { missing: 1 } }, { durations: { a: 0 } },
    { durations: { a: Number.MAX_SAFE_INTEGER } }, { allowTransfers: null },
    { allowTransfers: [["read", "unknown"]] }, { allowTransfers: ["read"] }]) {
    assert.throws(() => analyzeWorkflow(plan, options), TypeError);
  }
});

test("full size graph obeys per-agent and global bounds at each dispatch", () => {
  const steps = Array.from({ length: 256 }, (_, i) => step(String(i), i % 2 ? "a" : "b",
    i >= 8 ? [String(i - 8)] : []));
  const report = analyzeWorkflow({ steps, concurrency: 4, agentLimits: { a: 1 } });
  assert.equal(report.timeline.length, 256);
  assert.equal(report.lowerBound, 128);
  for (const { start, id } of report.timeline) {
    const busy = report.timeline.filter(t => t.start <= start && t.end > start);
    assert.ok(busy.length <= 4);
    assert.ok(busy.filter(t => t.agent === "a").length <= 1);
    if (+id >= 8) assert.ok(report.timeline.find(t => t.id === String(+id - 8)).end <= start);
  }
});
