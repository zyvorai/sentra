// Copyright 2027 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evalCommand } from "../src/eval-cli.js";
import { evalTrend } from "../src/eval-trend.js";

const ID = "11111111-1111-4111-8111-111111111111";
const SET = { id: ID, name: "golden", agent: "bot", revision: 2, cases: [{ name: "a", checks: [{ kind: "completed" }] }], gate: { max_drop: 5 } };
const run = (over) => ({ eval_id: ID, status: "done", revision: 2, total: 1, agent_version: "v1", started_at: "2026-01-01T00:00:00Z",
  results: [{ name: "a", passed: true, cost: 0.02 }], ...over });

const EARLIER = { revision: 1, replaced_at: "2026-01-01T00:00:00Z", cases: [{ name: "old\u001b[2K", checks: [{ kind: "completed" }] }] };

async function exec(args) {
  const calls = [];
  const out = [];
  const fetch = async (url, init) => {
    const path = new URL(url).pathname;
    calls.push({ method: init.method, path: path.replace(ID, "S"), body: init.body && JSON.parse(init.body) });
    if (path.endsWith("/revisions")) return Response.json({ items: [EARLIER] });
    if (path === "/v1/eval-runs") return Response.json({ items: [run()] });
    if (init.method === "GET") return Response.json({ items: [SET] });
    return Response.json({ ...SET, ...JSON.parse(init.body) });
  };
  const code = await evalCommand(args, { fetch, log: (l) => out.push(l), error: () => {}, env: { SENTRA_AGENT_TOKEN: "t" } });
  return { code, calls, out: out.join("\n") };
}

test("the gate keeps what is not named, and can be removed", async () => {
  const changed = await exec(["gate", "golden", "--max-cost-increase", "20", "--rollback"]);
  assert.equal(changed.code, 0);
  assert.deepEqual(changed.calls.at(-1), { method: "PATCH", path: "/v1/evals/S", body: { gate: { max_drop: 5, max_cost_increase: 20, rollback: true } } });
  assert.match(changed.out, /may rise 20%; on a live regression: roll back/);
  assert.deepEqual((await exec(["gate", ID, "--off"])).calls.at(-1).body, { gate: null });
  assert.equal((await exec(["gate", ID])).calls.length, 1);
  for (const bad of [["gate", ID, "--off", "--rollback"], ["gate", ID, "--max-drop", "x"], ["trends", ID, "--off"]]) {
    assert.equal((await exec(bad)).code, 1, bad.join(" "));
  }
});

test("a set round-trips through a file, and cases are replaced at its revision", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "evaldata-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "set.json");
  assert.equal((await exec(["export", "golden", file])).code, 0);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")),
    { format: "sentra-eval-dataset/1", name: "golden", agent: "bot", cases: SET.cases, gate: SET.gate });
  assert.deepEqual((await exec(["import", file, "--name", "copy"])).calls.at(-1),
    { method: "POST", path: "/v1/evals", body: { name: "copy", agent: "bot", cases: SET.cases, gate: SET.gate } });
  assert.deepEqual((await exec(["cases", "golden", file])).calls.at(-1),
    { method: "PATCH", path: "/v1/evals/S", body: { cases: SET.cases, revision: 2 } });
});

test("trends take the latest complete run of the current cases per version", () => {
  const rows = evalTrend(SET, [
    run({ started_at: "2026-01-02T00:00:00Z", results: [{ name: "a", passed: false, cost: 0 }] }),
    run(),
    run({ agent_version: "v2", revision: 1 }),
    run({ agent_version: "v3", started_at: "2026-01-03T00:00:00Z", results: [{ name: "a", passed: false, cost: 0, error: "timeout" }] }),
  ]);
  assert.deepEqual(rows, [{ agent_version: "v1", runs: 2, last_run_at: "2026-01-02T00:00:00Z", pass_rate: 0, cost_per_case: null, cost_per_pass: null }]);
});

test("earlier cases are listed, escaped, and restored at the current revision", async () => {
  const listed = await exec(["history", "golden"]);
  assert.equal(listed.code, 0);
  assert.match(listed.out, /revision 1: 1 cases/);
  assert.doesNotMatch(listed.out, /\u001b/);
  const restored = await exec(["restore", "golden", "1"]);
  assert.deepEqual(restored.calls.at(-1), { method: "PATCH", path: "/v1/evals/S", body: { cases: EARLIER.cases, revision: 2 } });
  await assert.rejects(exec(["restore", "golden", "7"]), /no kept revision 7/);
  assert.equal((await exec(["restore", "golden", "x"])).code, 1);
});

test("the gate takes a cost per passed case limit, and trends show it", async () => {
  const changed = await exec(["gate", "golden", "--max-cost-per-pass-increase", "15"]);
  assert.deepEqual(changed.calls.at(-1).body, { gate: { max_drop: 5, max_cost_per_pass_increase: 15 } });
  assert.match(changed.out, /cost per passed case may rise 15%/);
  assert.equal(evalTrend(SET, [run()])[0].cost_per_pass, 0.02);
  assert.match((await exec(["trends", "golden"])).out, /cost per pass\n.*\$0\.0200 +\$0\.0200/);
});
