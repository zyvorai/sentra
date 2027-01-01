// Copyright 2027 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { releaseCommand } from "../src/release-cli.js";

const score = (passed, cost) => ({ passed, total: 2, errors: 0, quality: passed * 50, cost });
const HELD = {
  agent: "coder", version: "bbbbbbbbbbbb", baseline_version: "aaaaaaaaaaaa", live_version: "aaaaaaaaaaaa", state: "held",
  reason: "golden: pass rate drops\u001b[2K",
  evals: [{ eval: "golden", reason: "pass rate drops", baseline: score(2, 0.01), candidate: score(1, 0.02) }],
};

async function exec(args, body, status = 200) {
  const out = [];
  const errors = [];
  const paths = [];
  const fetch = async (url, init) => {
    paths.push([init.method, new URL(url).pathname, init.headers.authorization]);
    return Response.json(body, { status });
  };
  const code = await releaseCommand(args, { fetch, log: (l) => out.push(l), error: (l) => errors.push(l), env: { SENTRA_AGENT_TOKEN: "t" } });
  return { code, paths, out: out.join("\n"), errors: errors.join("\n") };
}

test("a held release exits 2 and shows both scores, escaped", async () => {
  const r = await exec(["coder"], HELD);
  assert.equal(r.code, 2);
  assert.deepEqual(r.paths, [["GET", "/v1/agents/coder/release", "Bearer t"]]);
  assert.match(r.out, /version bbbbbbbbbbbb: held/);
  assert.match(r.out, /new {7}50% \(1\/2\), \$0\.0200 a case/);
  assert.match(r.out, /baseline {2}100% \(2\/2\)/);
  assert.doesNotMatch(r.out, /\u001b/);
});

test("released exits 0 and --json prints the record", async () => {
  const released = { ...HELD, state: "released", reason: null };
  const r = await exec(["coder", "--json"], released);
  assert.equal(r.code, 0);
  assert.deepEqual(JSON.parse(r.out), released);
});

test("bad arguments exit 1 without a request, and a 404 is an error", async () => {
  for (const args of [[], ["--json"], ["coder", "--nope"], ["coder", "--url"]]) {
    const r = await exec(args, HELD);
    assert.equal(r.code, 1);
    assert.equal(r.paths.length, 0);
  }
  await assert.rejects(exec(["coder"], { error: "no gated release for this agent" }, 404), /no gated release/);
});

test("--wait reads again while the version is scored, then reports the verdict", async () => {
  const bodies = [{ ...HELD, state: "evaluating", evals: [] }, { ...HELD, state: "released", reason: null }];
  const out = [];
  let calls = 0;
  const fetch = async () => Response.json(bodies[Math.min(calls++, 1)]);
  const code = await releaseCommand(["coder", "--wait", "--version", HELD.version],
    { fetch, intervalMs: 1, log: (l) => out.push(l), env: {} });
  assert.equal(code, 0);
  assert.equal(calls, 2);
  assert.match(out.join("\n"), /: released/);
});

test("--wait gives up at the timeout and exits 2", async () => {
  const scoring = { ...HELD, state: "evaluating", evals: [] };
  const code = await releaseCommand(["coder", "--wait", "--timeout", "1"],
    { fetch: async () => Response.json(scoring), intervalMs: 100, log: () => {}, env: {} });
  assert.equal(code, 2);
});

test("--version that is not the latest gated release follows what is live", async () => {
  const live = await exec(["coder", "--version", "aaaaaaaaaaaa"], HELD);
  assert.equal(live.code, 0);
  assert.match(live.out, /version aaaaaaaaaaaa: live/);
  const gone = await exec(["coder", "--version", "cccccccccccc", "--wait"], { ...HELD, state: "evaluating" });
  assert.equal(gone.code, 2);
  assert.equal(gone.paths.length, 1);
  for (const args of [["coder", "--timeout", "5"], ["coder", "--wait", "--timeout", "0"], ["coder", "--wait", "--timeout", "x"]]) {
    assert.equal((await exec(args, HELD)).code, 1, args.join(" "));
  }
});

test("a score with passes shows the cost per passed case", async () => {
  const r = await exec(["coder"], HELD);
  assert.match(r.out, /\$0\.0200 a case, \$0\.0400 a passed case/);
});
