// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));

// Exercise the packaged CLI, SDK auth, JSON requests, and event stream parser
// across fresh processes. The stub retains sessions across client failures.
async function setup(t, mode) {
  const cwd = await mkdtemp(join(tmpdir(), "workflow-cli-"));
  const sessions = new Map();
  const requests = [];
  let droppedStreams = 0;
  const server = createServer(async (req, res) => {
    const json = value => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(value));
    };
    if (req.headers.authorization !== "Bearer local-fixture") {
      res.writeHead(401).end();
      return;
    }
    requests.push(req.method + " " + req.url);
    if (req.method === "GET" && req.url === "/v1/sessions") return json({ items: [...sessions.values()] });
    if (req.method === "GET" && req.url.startsWith("/v1/agents/")) {
      return json({ name: req.url.split("/").at(-1), digest_sha256: "a".repeat(64),
        version: "a".repeat(12), manifest: { secret: "private-setting" } });
    }
    if (req.method === "GET" && req.url.startsWith("/v1/audit?")) {
      const params = new URL(req.url, "http://localhost").searchParams;
      return json({ chain: { chain_ok: true }, items: [{
        session_id: params.get("session_id"), seq: 1, action: "model.call", phase: "performed",
        detail: { model: "demo", prompt_tokens: 1000, completion_tokens: 0 },
      }] });
    }
    const verified = req.url === "/v1/sessions/verified";
    if (req.method === "POST" && (verified || req.url === "/v1/sessions")) {
      let body = "";
      for await (const chunk of req) body += chunk;
      const envelope = JSON.parse(body);
      if (verified && (mode === "changed" || envelope.expected_digest_sha256 !== "a".repeat(64))) {
        return res.writeHead(412).end();
      }
      const request = verified ? { ...envelope.request, agent_version: "a".repeat(12) } : envelope;
      const existing = sessions.get(request.request_id);
      if (existing) return json(existing);
      const session = { ...request, id: String(sessions.size + 1) };
      sessions.set(request.request_id, session);
      if (mode === "lost-create") {
        mode = "";
        res.destroy();
        return;
      }
      return json(session);
    }
    const [, , , id, stream] = req.url.split("/");
    const session = [...sessions.values()].find(item => item.id === id);
    if (!session) return res.writeHead(404).end();
    if (!stream) return json(session);
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const send = event => res.write("data: " + JSON.stringify(event) + "\n\n");
    send({ seq: 1, kind: "progress", data: {} });
    if (mode === "lost-events" && id === "2") {
      if (++droppedStreams === 2) mode = "";
      res.end();
      return;
    }
    send({ seq: 2, kind: mode === "failed" ? "session.failed" : "session.result", data: "sensitive-output" });
    res.end();
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.close();
    await rm(cwd, { recursive: true, force: true });
  });
  const env = {
    ...process.env,
    SENTRA_AGENT_URL: "http://127.0.0.1:" + server.address().port,
    SENTRA_AGENT_TOKEN: "local-fixture",
  };
  await writeFile(join(cwd, "plan.json"), JSON.stringify({ steps: [
    { id: "a", agent: "reader", input: "sensitive-input" },
    { id: "b", agent: "writer", needs: ["a"], collect: ["a"] },
  ] }));
  const run = (...args) => new Promise(resolve => {
    execFile(process.execPath, [cli, "workflow", ...args], { env, cwd, timeout: 15000 },
      (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }));
  });
  return { cwd, run, requests, sessions };
}

test("a lost POST response reuses the original request ID across CLI invocations", async t => {
  const { cwd, run, sessions, requests } = await setup(t, "lost-create");
  const plan = await run("validate", "plan.json");
  assert.equal(plan.code, 0, plan.stderr);
  assert.deepEqual(JSON.parse(plan.stdout).layers, [["a"], ["b"]]);
  assert.equal(requests.length, 0);
  assert.equal((await run("run", "plan.json", "run.json")).code, 1);
  assert.equal(sessions.size, 1);
  const status = await run("status", "run.json");
  assert.equal(JSON.parse(status.stdout).jobs[0].status, "starting");
  const resumed = await run("resume", "plan.json", "run.json");
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.equal(sessions.size, 2);
  assert.equal(requests.filter(item => item.startsWith("POST")).length, 3);
  const [first, second] = sessions.values();
  assert.match(first.request_id, /^workflow:[a-f0-9-]+:a$/);
  assert.deepEqual(second.input, { input: null, results: { a: "sensitive-output" } });
  assert.doesNotMatch(resumed.stdout, /sensitive-|local-fixture/);
  assert.doesNotMatch(await readFile(join(cwd, "run.json"), "utf8"), /local-fixture|sensitive-input/);
  const count = requests.length;
  const again = await run("resume", "plan.json", "run.json");
  assert.equal(again.stdout, resumed.stdout);
  assert.equal(requests.length, count);
});

test("stream failure preserves completed results and reconnects to the known session", async t => {
  const { run, requests } = await setup(t, "lost-events");
  // Two clean EOFs cause a recoverable failure, including the one journal replay.
  const started = await run("run", "plan.json", "run.json");
  assert.equal(started.code, 1);
  const status = await run("status", "run.json");
  assert.deepEqual(JSON.parse(status.stdout).jobs.map(job => job.status), ["completed", "running"]);
  const before = requests.length;
  const resumed = await run("resume", "plan.json", "run.json");
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.deepEqual(requests.slice(before), ["GET /v1/sessions/2", "GET /v1/sessions/2/events?after=0"]);
});

test("terminal failures yield exit 2 and skip children", async t => {
  const { run, sessions } = await setup(t, "failed");
  const result = await run("run", "plan.json", "run.json");
  assert.equal(result.code, 2, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).jobs.map(job => job.status), ["failed", "skipped"]);
  assert.equal(sessions.size, 1);
});

test("CLI preflight emits a reviewable digest map and pinned runs use only verified POSTs", async t => {
  const { cwd, run, requests } = await setup(t);
  const check = await run("preflight", "plan.json");
  assert.equal(check.code, 0, check.stderr);
  assert.doesNotMatch(check.stdout, /private-setting|sensitive-input|local-fixture/);
  assert.deepEqual(requests.slice().sort(), ["GET /v1/agents/reader", "GET /v1/agents/writer"]);
  const file = join(cwd, "plan.json");
  const plan = JSON.parse(await readFile(file, "utf8"));
  plan.digests = JSON.parse(check.stdout).digests;
  await writeFile(file, JSON.stringify(plan));
  const result = await run("run", "plan.json", "state.json");
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(requests.filter(r => r.startsWith("POST")), Array(2).fill("POST /v1/sessions/verified"));
  plan.digests.reader = "b".repeat(64);
  await writeFile(file, JSON.stringify(plan));
  const changed = await run("preflight", "plan.json");
  assert.equal(changed.code, 2);
  assert.equal(JSON.parse(changed.stdout).blocked.length, 2);
});

test("drift at admission never falls back to a normal start", async t => {
  const { cwd, run, requests } = await setup(t, "changed");
  const file = join(cwd, "plan.json");
  const plan = JSON.parse(await readFile(file, "utf8"));
  plan.digests = { reader: "a".repeat(64), writer: "a".repeat(64) };
  await writeFile(file, JSON.stringify(plan));
  assert.equal((await run("run", "plan.json", "state.json")).code, 1);
  assert.deepEqual(requests, ["POST /v1/sessions/verified"]);
});

test("offline analysis reports violations, separates invalid policy and never contacts the host", async t => {
  const { cwd, run, requests } = await setup(t);
  const preview = await run("analyze", "plan.json");
  assert.equal(preview.code, 0, preview.stderr);
  assert.equal(JSON.parse(preview.stdout).elapsed, 2);
  const file = join(cwd, "policy.json");
  await writeFile(file, JSON.stringify({ requirePins: true, allowTransfers: [] }));
  const blocked = await run("analyze", "plan.json", "policy.json");
  assert.equal(blocked.code, 2);
  assert.deepEqual(JSON.parse(blocked.stdout).violations.map(v => v.kind), ["unpinned", "transfer"]);
  assert.doesNotMatch(blocked.stdout, /sensitive-input|local-fixture/);
  await writeFile(file, "{private");
  const bad = await run("analyze", "plan.json", "policy.json");
  assert.equal(bad.code, 1);
  assert.doesNotMatch(bad.stderr, /private/);
  assert.deepEqual(requests, []);
});

test("CLI enforces policy before network access and binds the analysis hash on resume", async t => {
  const { cwd, run, requests } = await setup(t);
  const args = ["plan.json", "state.json", "--policy", "policy.json"];
  const file = join(cwd, "policy.json");
  await writeFile(file, JSON.stringify({ allowTransfers: [] }));
  const blocked = await run("run", ...args);
  assert.equal(blocked.code, 2);
  assert.equal(JSON.parse(blocked.stdout).violations[0].kind, "transfer");
  assert.doesNotMatch(blocked.stdout, /sensitive-input|local-fixture/);
  for (const policy of [{ maxActive: 0 }, { maxActive: 65 }, { requireSameUser: 1 }, null]) {
    await writeFile(file, JSON.stringify(policy));
    assert.equal((await run("run", ...args)).code, 1);
  }
  assert.deepEqual(requests, []);
  await writeFile(file, JSON.stringify({ maxActive: 1, allowTransfers: [["reader", "writer"]] }));
  const analysis = JSON.parse((await run("analyze", "plan.json", "policy.json")).stdout);
  assert.equal(analysis.concurrency, 1);
  const started = await run("run", ...args);
  assert.equal(started.code, 0, started.stderr);
  assert.equal(JSON.parse(started.stdout).policyHash, analysis.policyHash);
  const count = requests.length;
  assert.equal((await run("resume", "plan.json", "state.json")).code, 1);
  assert.equal((await run("resume", ...args)).code, 0);
  assert.equal(requests.length, count);
});

test("reconcile recovers a lost admission without repeating the POST or reading events", async t => {
  const { cwd, run, requests } = await setup(t, "lost-create");
  const args = ["plan.json", "state.json", "--policy", "policy.json"];
  await writeFile(join(cwd, "policy.json"), JSON.stringify({ maxActive: 1 }));
  assert.equal((await run("run", ...args)).code, 1);
  const file = join(cwd, "state.json");
  const before = await readFile(file);
  assert.equal((await run("reconcile", "plan.json", "state.json")).code, 1);
  const preview = await run("reconcile", ...args);
  assert.equal(preview.code, 0, preview.stderr);
  assert.deepEqual(JSON.parse(preview.stdout).rows.map(row => row.action), ["attach", "queued"]);
  assert.doesNotMatch(preview.stdout, /sensitive|local-fixture|workflow:/);
  assert.deepEqual(await readFile(file), before);
  const repaired = await run("reconcile", ...args, "--apply");
  assert.equal(repaired.code, 0, repaired.stderr);
  assert.equal(JSON.parse(repaired.stdout).applied, true);
  assert.deepEqual(requests, ["POST /v1/sessions", "GET /v1/sessions", "GET /v1/sessions"]);
  assert.equal(JSON.parse(await readFile(file, "utf8")).jobs[0].status, "running");
  const resumed = await run("resume", ...args);
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.equal(requests.filter(r => r.startsWith("POST")).length, 2);
  const count = requests.length;
  const done = await run("reconcile", ...args, "--apply");
  assert.equal(JSON.parse(done.stdout).applied, false);
  assert.equal(requests.length, count);
});

test("retry previews and prepares fresh work without session calls", async t => {
  const { cwd, run, requests } = await setup(t, "failed");
  await writeFile(join(cwd, "gate.json"), JSON.stringify({ maxActive: 1 }));
  const args = ["plan.json", "original.json", "--policy", "gate.json"];
  assert.equal((await run("run", ...args)).code, 2);
  const count = requests.length;
  const preview = await run("retry", ...args, "--step", "a");
  assert.equal(preview.code, 0, preview.stderr);
  assert.equal(JSON.parse(preview.stdout).sessions, 2);
  assert.doesNotMatch(preview.stdout, /sensitive|local-fixture/);
  const saved = await run("retry", ...args, "--out", "next.json", "--step", "a");
  assert.equal(saved.code, 0, saved.stderr);
  assert.equal(requests.length, count);
  assert.equal((await run("retry", ...args, "--out", "next.json")).code, 1);
  const status = JSON.parse((await run("status", "next.json")).stdout);
  assert.equal(status.parentRunId, JSON.parse(preview.stdout).parentRunId);
  assert.deepEqual(status.jobs.map(job => job.status), ["queued", "queued"]);
  assert.equal((await run("resume", "plan.json", "next.json")).code, 1);
  assert.equal(requests.length, count);
});

test("history checks limits offline and returns separate errors for incomplete ancestry", async t => {
  const { cwd, run, requests } = await setup(t, "failed");
  assert.equal((await run("run", "plan.json", "original.json")).code, 2);
  const count = requests.length;
  assert.equal((await run("retry", "plan.json", "original.json", "--out", "next.json")).code, 0);
  const args = ["history", "next.json", "original.json"];
  const result = await run(...args);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).totals.sessions, 1);
  assert.doesNotMatch(result.stdout, /local-fixture|sensitive|sessionId/);
  await writeFile(join(cwd, "limits.json"), JSON.stringify({ sessions: 0 }));
  const over = await run(...args, "--limits", "limits.json");
  assert.equal(over.code, 2);
  assert.equal(JSON.parse(over.stdout).violations[0].actual, 1);
  assert.equal((await run("history", "next.json")).code, 1);
  assert.equal(requests.length, count);
});

test("workflow usage reads only session metadata and audits and gates cost", async t => {
  const { cwd, run, requests, sessions } = await setup(t);
  assert.equal((await run("run", "plan.json", "original.json")).code, 0);
  for (const session of sessions.values()) session.status = "completed";
  const count = requests.length;
  const args = ["usage", "plan.json", "prices.json", "original.json"];
  const priceFile = { prices: { demo: { input_per_mtok: 1, output_per_mtok: 1 } } };
  await writeFile(join(cwd, "prices.json"), JSON.stringify({ priceFile, budget: 1 }));
  const report = await run(...args);
  assert.equal(report.code, 0, report.stderr);
  assert.equal(JSON.parse(report.stdout).totals.knownCost, 0.002);
  assert.doesNotMatch(report.stdout, /sensitive|local-fixture|sessionId/);
  await writeFile(join(cwd, "prices.json"), JSON.stringify({ priceFile, budget: 0.001 }));
  assert.equal((await run(...args)).code, 2);
  assert.equal(requests.slice(count).length, 8);
  assert.ok(requests.slice(count).every(line => /^GET \/v1\/(sessions\/\d+$|audit\?)/.test(line)));
});

test("fund-retry reserves for downstream work and only writes with explicit --out", async t => {
  const { cwd, run, requests, sessions } = await setup(t, "failed");
  assert.equal((await run("run", "plan.json", "original.json")).code, 2);
  for (const session of sessions.values()) session.status = "failed";
  const count = requests.length;
  const args = ["fund-retry", "plan.json", "settings.json", "original.json"];
  const file = join(cwd, "settings.json");
  const priceFile = { currency: "USD", prices: { demo: { input_per_mtok: 1, output_per_mtok: 1 } } };
  const spend = { priceFile, limitMicros: 2999, reserveMicros: 1000 };
  await writeFile(file, JSON.stringify({ spend }));
  const denied = await run(...args, "--out", "retry.json");
  assert.equal(denied.code, 2, denied.stderr);
  assert.equal(JSON.parse(denied.stdout).reservedMicros, 2000);
  spend.limitMicros = 3000;
  await writeFile(file, JSON.stringify({ spend }));
  const preview = await run(...args);
  assert.equal(preview.code, 0, preview.stderr);
  assert.equal(JSON.parse(preview.stdout).status, "preview");
  const hash = JSON.parse(preview.stdout).reviewHash;
  const stale = await run(...args, "--out", "retry.json", "--expect", "0".repeat(64));
  assert.equal(stale.code, 2);
  assert.deepEqual(JSON.parse(stale.stdout).reasons, ["review_changed"]);
  const saved = await run(...args, "--expect", hash, "--out", "retry.json");
  assert.equal(saved.code, 0, saved.stderr);
  assert.equal(JSON.parse(saved.stdout).status, "prepared");
  assert.ok(requests.slice(count).every(line => line.startsWith("GET ")));
});

test("settle accounts for skipped work and never reads inherited session data", async t => {
  const { cwd, run, requests, sessions } = await setup(t, "failed");
  assert.equal((await run("run", "plan.json", "original.json")).code, 2);
  for (const session of sessions.values()) session.status = "failed";
  const priceFile = { currency: "USD", prices: { demo: { input_per_mtok: 1, output_per_mtok: 1 } } };
  const spend = { priceFile, limitMicros: 3000, reserveMicros: 1000 };
  await writeFile(join(cwd, "fund.json"), JSON.stringify({ spend }));
  await writeFile(join(cwd, "prices.json"), JSON.stringify({ priceFile }));
  const prepared = await run("fund-retry", "plan.json", "fund.json", "original.json", "--out", "retry.json");
  assert.equal(prepared.code, 0, prepared.stderr);
  const args = ["settle", "plan.json", "prices.json", "retry.json"];
  assert.equal((await run(...args)).code, 2);
  assert.equal((await run("resume", "plan.json", "retry.json")).code, 2);
  for (const session of sessions.values()) session.status = "failed";
  const count = requests.length;
  const result = await run(...args);
  assert.equal(result.code, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.totals.varianceMicros, -1000);
  assert.equal(report.steps[1].status, "skipped");
  assert.equal(report.steps[1].actualMicros, 0);
  assert.equal(requests.length - count, 2);
  assert.equal(requests[count], "GET /v1/sessions/2");
  assert.doesNotMatch(result.stdout, /sensitive|local-fixture/);
});

test("diff gates plan changes offline and keeps input values out of CLI output", async t => {
  const { cwd, run, requests } = await setup(t);
  const next = JSON.parse(await readFile(join(cwd, "plan.json"), "utf8"));
  next.steps[0].input = "sensitive-replacement";
  await writeFile(join(cwd, "next.json"), JSON.stringify(next));
  const args = ["diff", "plan.json", "next.json"];
  assert.equal((await run(...args)).code, 0);
  await writeFile(join(cwd, "options.json"), JSON.stringify({ limits: { modified: 0 } }));
  const result = await run(...args, "options.json");
  assert.equal(result.code, 2, result.stderr);
  assert.equal(JSON.parse(result.stdout).totals.affected, 2);
  assert.doesNotMatch(result.stdout, /sensitive|local-fixture/);
  await writeFile(join(cwd, "next.json"), "{sensitive");
  const bad = await run(...args);
  assert.equal(bad.code, 1);
  assert.doesNotMatch(bad.stderr, /sensitive/);
  assert.deepEqual(requests, []);
});
