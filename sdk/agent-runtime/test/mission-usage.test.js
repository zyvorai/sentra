// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Sentra } from "@zyvor/sentra-agent";
import { missionUsage, runMission } from "@zyvor/sentra-agent/workflow";

const priceFile = JSON.parse(readFileSync(new URL("../examples/mission-prices.json", import.meta.url)));
const config = {
  objective: "sensitive objective", user_id: "sensitive principal", planner: "plan", reviewer: "review",
  workers: [{ agent: "worker", capabilities: ["draft"] }], maxRetries: 1, maxSessions: 9,
};

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "mission-usage-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const checkpoint = join(dir, "run");
  const sessions = new Map(), reads = [];
  const client = {
    baseUrl: "https://runtime.example",
    sessions: {
      async get(id) { return sessions.get(id); },
      async create(req) {
        const session = { ...req, id: randomUUID(), status: "completed", async result() {
          if (req.agent === "plan") {
            return { tasks: [{ id: "doc", capability: "draft", instruction: "sensitive instruction" }] };
          }
          if (req.request_id.endsWith(":worker:doc:1")) {
            session.status = "failed";
            throw Error("sensitive failure");
          }
          if (req.agent === "review") return req.request_id.endsWith(":0")
            ? { passed: false, feedback: "sensitive feedback" } : { passed: true };
          return "sensitive result";
        } };
        sessions.set(session.id, session);
        return session;
      },
    },
    evidence: { async audit({ sessionId, limit }) {
      assert.equal(limit, 500);
      reads.push(sessionId);
      return { chain: { chain_ok: true }, items: [
        { session_id: sessionId, seq: 1, action: "model.call", phase: "performed",
          detail: { model: "example-model", prompt_tokens: 1000, completion_tokens: 500, extra: "sensitive data" } },
      ] };
    } },
  };
  await runMission(client, config, { checkpoint, approve: () => true });
  const report = settings => missionUsage(client, config, { checkpoint, priceFile, ...settings });
  const change = fn => {
    const state = JSON.parse(readFileSync(checkpoint, "utf8"));
    fn(state);
    writeFileSync(checkpoint, JSON.stringify(state));
  };
  return { client, checkpoint, sessions, reads, report, change };
}

test("planner, revisions and retry within a revision reconcile without exposing content", async t => {
  const { report, checkpoint, reads } = await fixture(t);
  const before = readFileSync(checkpoint);
  const data = await report({ budget: 1 });
  assert.equal(data.partial, false);
  assert.equal(data.totals.calls, 6);
  assert.equal(data.totals.knownCost, 0.024);
  assert.equal(data.totals.promptTokens, 6000);
  assert.equal(data.initial.calls, 3);
  assert.equal(data.revisions.calls, 2);
  assert.equal(data.retries.calls, 1);
  assert.equal(data.sessions[4].category, "retry");
  assert.equal(data.tasks[0].usage.calls, 5);
  assert.equal(data.deployments.find(d => d.agent === "worker").sessions, 3);
  assert.equal(data.roles.find(r => r.role === "reviewer").usage.calls, 2);
  assert.equal(data.models[0].usage.calls, 6);
  assert.equal(data.budget.state, "below");
  assert.equal(new Set(reads).size, 6);
  assert.doesNotMatch(JSON.stringify(data), /sensitive|inputDigest|requestId/);
  assert.deepEqual(readFileSync(checkpoint), before);
});

test("incomplete evidence cannot clear a budget and known spend can still reach it", async t => {
  const { report, client, sessions } = await fixture(t);
  const first = sessions.keys().next().value;
  const audit = client.evidence.audit;
  client.evidence.audit = async args => {
    if (args.sessionId === first) throw Object.assign(Error("gone"), { status: 404 });
    return audit(args);
  };
  const data = await report({ budget: 1 });
  assert.equal(data.budget.state, "unknown");
  assert.equal(data.budget.remaining, null);
  assert.equal(data.deployments[0].partial, true);
  assert.equal((await report({ budget: 0.01 })).budget.state, "reached");
  assert.equal((await report({ priceFile: {} })).totals.missingPrice, 5);
});

test("legacy checkpoints distinguish reordered inputs while new digests tolerate key order", async t => {
  const { report, sessions, change } = await fixture(t);
  const planner = sessions.values().next().value;
  planner.input = Object.fromEntries(Object.entries(planner.input).reverse());
  assert.equal((await report()).partial, false);
  change(state => { delete state.jobs[0].inputDigest; });
  assert.deepEqual((await report()).sessions[0].issues, ["legacy_input_unverified"]);
});

test("changed candidate, duplicate session and wrong runtime are rejected", async t => {
  const { report, sessions, change, client, reads } = await fixture(t);
  client.baseUrl += "/wrong";
  await assert.rejects(report(), /checkpoint mismatch/);
  client.baseUrl = "https://runtime.example";
  [...sessions.values()][2].input.candidate = "different";
  await assert.rejects(report(), /identity mismatch/);
  assert.equal(reads.length, 2);
  change(state => { state.jobs[1].sessionId = state.jobs[0].sessionId; });
  await assert.rejects(report(), /assignment/);
});

test("rejects untrusted audit rows, cancellation and invalid price cards", async t => {
  const { report, client, reads } = await fixture(t);
  await assert.rejects(report({ signal: AbortSignal.abort() }), /abort/i);
  await assert.rejects(report({ budget: -1 }), /invalid/);
  await assert.rejects(report({ priceFile: { prices: { x: {} } } }), /invalid/);
  assert.deepEqual(reads, []);
  client.evidence.audit = async () => ({ chain: { chain_ok: false }, items: [] });
  await assert.rejects(report(), /unverified/);
  client.evidence.audit = async () => ({ chain: { chain_ok: true }, items: [{ session_id: "wrong", seq: 1 }] });
  await assert.rejects(report(), /ambiguous/);
});

test("Sentra restricts requests to session and audit reads", async t => {
  const { client, checkpoint, sessions } = await fixture(t);
  let count = 0;
  const api = new Sentra({ baseUrl: client.baseUrl, fetch: async (url, init) => {
    count++;
    assert.equal(init.method, "GET");
    const { pathname, searchParams } = new URL(url);
    if (pathname === "/v1/audit") {
      assert.equal(searchParams.get("limit"), "500");
      return Response.json(await client.evidence.audit({ sessionId: searchParams.get("session_id"), limit: 500 }));
    }
    assert.match(pathname, /^\/v1\/sessions\/[a-f0-9-]+$/);
    return Response.json(sessions.get(pathname.split("/").pop()));
  } });
  const data = await missionUsage(api, config, { checkpoint, priceFile });
  assert.equal(data.totals.calls, 6);
  assert.equal(count, 12);
});

test("a gap between dispatched tasks does not clear the mission budget", async t => {
  const { report, change } = await fixture(t);
  change(state => { state.monitor.phase = "running"; });
  const data = await report({ budget: 1 });
  assert.equal(data.settled, false);
  assert.equal(data.partial, true);
  assert.equal(data.budget.state, "unknown");
  assert.equal(data.budget.remaining, null);
});

test("CLI reports an empty checkpoint as partial, rejects invalid budgets and signals a zero limit", async t => {
  const { checkpoint, change, client } = await fixture(t);
  change(state => { state.jobs = []; });
  const path = checkpoint + ".config";
  writeFileSync(path, JSON.stringify(config));
  const cli = fileURLToPath(new URL("../examples/mission-usage.mjs", import.meta.url));
  const prices = fileURLToPath(new URL("../examples/mission-prices.json", import.meta.url));
  const run = budget => spawnSync(process.execPath, [cli, path, checkpoint, prices, budget],
    { encoding: "utf8", env: { ...process.env, SENTRA_AGENT_URL: client.baseUrl } });
  const partial = run("1");
  assert.equal(partial.status, 4, partial.stderr);
  assert.equal(JSON.parse(partial.stdout).budget.state, "unknown");
  assert.equal(run("0").status, 3);
  assert.equal(run("-1").status, 2);
});
