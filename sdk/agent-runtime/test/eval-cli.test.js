// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evalCommand, parseEvalArgs, pickBaseline, resolveEval } from "../src/eval-cli.js";
import { Sentra } from "../src/index.js";

const SET = "11111111-1111-4111-8111-111111111111";
const item = (name, passed = true, cost = 0.01) => ({ name, passed, cost, checks: [] });
const run = (results, changes = {}) => ({
  id: "run-2", eval_id: SET, agent: "reader", agent_version: "v2", status: "done",
  started_at: "2026-12-18T10:00:00Z", total: results.length, results, ...changes,
});

// Answers the calls the command makes, in any order, from a table.
function server({ sets = [{ id: SET, name: "basics", agent: "reader" }], finished, history = [] }) {
  const calls = [];
  const fetch = async (url, init) => {
    const path = new URL(url).pathname;
    calls.push(`${init.method} ${path}`);
    if (path === "/v1/evals") return Response.json({ items: sets });
    if (path === `/v1/evals/${SET}/run`) return Response.json({ ...finished, status: "running", results: [] });
    if (path === "/v1/eval-runs") return Response.json({ items: [finished, ...history] });
    return Response.json({ error: "unexpected " + path }, { status: 404 });
  };
  return { fetch, calls };
}

async function exec(args, setup) {
  const dir = await mkdtemp(join(tmpdir(), "evalcli-"));
  const summaryFile = join(dir, "summary.md");
  const lines = [];
  const { fetch, calls } = server(setup);
  const code = await evalCommand(args, { fetch, log: l => lines.push(l), env: {}, summaryFile, intervalMs: 1 });
  return { code, out: lines.join("\n"), calls, summary: await readFile(summaryFile, "utf8").catch(() => "") };
}

test("parses the gate options and refuses the rest", () => {
  const o = parseEvalArgs(["run", "basics", "--min-pass-rate", "0.9", "--max-cost", "0.5", "--baseline", "latest", "--max-regressions", "1", "--timeout", "30", "--json"]);
  assert.deepEqual([o.minPassRate, o.maxCost, o.baseline, o.maxRegressions, o.timeout, o.json], [0.9, 0.5, true, 1, 30, true]);
  for (const bad of [[], ["run"], ["run", "x", "--min-pass-rate", "1.5"], ["run", "x", "--timeout", "0"], ["run", "x", "--baseline", "abc"],
    ["run", "x", "--max-regressions", "1.5"], ["run", "x", "--nope"], ["run", "x", "--url"]]) {
    assert.throws(() => parseEvalArgs(bad), Error, JSON.stringify(bad));
  }
});

test("exit 0 when every case passes", async () => {
  const r = await exec(["run", "basics"], { finished: run([item("a"), item("b")]) });
  assert.equal(r.code, 0);
  assert.match(r.out, /2\/2 cases passed \(100%\)/);
  assert.match(r.out, /gate: passed/);
  assert.match(r.summary, /Agent eval passed/);
});

test("exit 2 and the failed case named when the pass rate is below the gate", async () => {
  const r = await exec(["run", SET, "--min-pass-rate", "0.9"], { finished: run([item("a"), item("b", false)]) });
  assert.equal(r.code, 2);
  assert.match(r.out, /failed: b/);
  assert.match(r.out, /gate: FAILED \(pass_rate\)/);
  assert.match(r.summary, /Agent eval FAILED/);
  assert.equal(r.calls.filter(c => c.startsWith("POST")).length, 1, "starts exactly one run");
});

test("a lower gate accepts a partial pass; an errored case still fails it", async () => {
  const some = await exec(["run", "basics", "--min-pass-rate", "0.5"], { finished: run([item("a"), item("b", false)]) });
  assert.equal(some.code, 0);
  const errored = await exec(["run", "basics", "--min-pass-rate", "0"], { finished: run([item("a"), { ...item("b", false), error: "timed out" }]) });
  assert.equal(errored.code, 2);
  assert.match(errored.out, /could not run/);
});

test("the cost gate needs every case to report a cost", async () => {
  const over = await exec(["run", "basics", "--max-cost", "0.01"], { finished: run([item("a"), item("b")]) });
  assert.equal(over.code, 2);
  assert.match(over.out, /\(cost\)/);
  const unknown = await exec(["run", "basics", "--max-cost", "5"], { finished: run([item("a"), { name: "b", passed: true, checks: [] }]) });
  assert.equal(unknown.code, 2);
  assert.match(unknown.out, /incomplete_cost/);
});

test("--baseline latest reports regressions against the previous finished run", async () => {
  const before = run([item("a"), item("b")], { id: "run-1", started_at: "2026-12-17T10:00:00Z" });
  const now = run([item("a"), item("b", false)]);
  const r = await exec(["run", "basics", "--min-pass-rate", "0", "--baseline", "latest"], { finished: now, history: [before] });
  assert.equal(r.code, 2);
  assert.match(r.out, /regressed: b/);
  assert.match(r.out, /regressions/);
  const lenient = await exec(["run", "basics", "--min-pass-rate", "0", "--baseline", "latest", "--max-regressions", "1"], { finished: now, history: [before] });
  assert.equal(lenient.code, 0);
});

test("--json prints the report without case text", async () => {
  const r = await exec(["run", "basics", "--json"], { finished: run([item("a")]) });
  const report = JSON.parse(r.out);
  assert.equal(report.ok, true);
  assert.equal(report.run_id, "run-2");
  assert.equal(report.current.passed, 1);
});

test("a name must match exactly one evaluation", async () => {
  const client = new Sentra({ fetch: async () => Response.json({ items: [{ id: SET, name: "basics" }, { id: "22222222-2222-4222-8222-222222222222", name: "basics" }, { id: "33333333-3333-4333-8333-333333333333", name: "other" }] }) });
  await assert.rejects(resolveEval(client, "basics"), /use the id/);
  await assert.rejects(resolveEval(client, "missing"), /no evaluation named/);
  assert.equal((await resolveEval(client, "other")).id, "33333333-3333-4333-8333-333333333333");
  await assert.rejects(resolveEval(client, "44444444-4444-4444-8444-444444444444"), /no evaluation with that id/);
});

test("the baseline is the newest earlier finished run of the same agent", () => {
  const now = run([item("a")]);
  const runs = [
    now,
    run([item("a")], { id: "old", started_at: "2026-12-10T00:00:00Z" }),
    run([item("a")], { id: "newer", started_at: "2026-12-17T00:00:00Z" }),
    run([item("a")], { id: "running", status: "running", started_at: "2026-12-18T09:00:00Z" }),
    run([item("a")], { id: "other-agent", agent: "writer", started_at: "2026-12-18T09:30:00Z" }),
    run([item("a")], { id: "later", started_at: "2026-12-19T00:00:00Z" }),
  ];
  assert.equal(pickBaseline(runs, now).id, "newer");
  assert.equal(pickBaseline([now], now), null);
});

test("--junit writes a case per test and the gate as one more, escaped", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "junit-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "report.xml");
  const finished = run([
    item("a"),
    { ...item("b <&>\"", false), checks: [{ check: { kind: "contains", text: "x" }, passed: false, detail: "no\u0000\u001b <tag>" }] },
    { ...item("c", false), error: "timed out" },
  ]);
  const r = await exec(["run", "basics", "--min-pass-rate", "0", "--junit", file], { finished });
  assert.equal(r.code, 2);
  const xml = await readFile(file, "utf8");
  assert.match(xml, /tests="4" failures="2" errors="1"/);
  assert.match(xml, /name="b &#60;&#38;&#62;&#34;"><failure message="contains: no\uFFFD\uFFFD &#60;tag&#62;"\/>/);
  assert.match(xml, /name="c"><error message="timed out"\/>/);
  assert.match(xml, /name="release gate"><failure message="case_errors"\/>/);
  const ok = await exec(["run", "basics", "--junit", file], { finished: run([item("a")]) });
  assert.equal(ok.code, 0);
  assert.match(await readFile(file, "utf8"), /tests="2" failures="0" errors="0"[^]*name="release gate"><\/testcase>/);
});
