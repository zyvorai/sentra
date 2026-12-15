// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Fabric } from "@zyvor/sentra-agent";
import { briefUsage, runCheckpointedBrief } from "@zyvor/sentra-agent/workflow";

const config = {
  objective: "private task", user_id: "alice",
  sources: [{ id: "private-source", title: "private title", text: "private quote" }],
  approve: () => true,
};
const priceFile = { currency: "USD", prices: { small: { input_per_mtok: 2, output_per_mtok: 4 } } };
const call = { action: "model.call", phase: "performed",
  detail: { model: "small", prompt_tokens: 1000, completion_tokens: 500, credential: "private key" } };

async function fixture(t, retry = false) {
  const dir = mkdtempSync(join(tmpdir(), "usage-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const checkpoint = join(dir, "brief.json");
  const sessions = new Map();
  const reads = [];
  let failed;
  const client = {
    baseUrl: "https://runtime.example",
    sessions: {
      async get(id) { return sessions.get(id); },
      async create(req) {
        const id = randomUUID();
        const source = "private-source";
        const session = { ...req, id, status: "completed", async result() {
          switch (req.agent) {
            case "brief-planner": return { tasks: [{ source, question: "private question" }] };
            case "brief-worker":
              if (retry && !failed) {
                failed = id;
                session.status = "failed";
                throw Error("worker failed");
              }
              return { source, claim: "private claim", quote: "quote" };
            case "brief-reviewer": return { passed: true };
            case "brief-verifier": return { citations: [{ source, start: 8, end: 13 }] };
            case "brief-supervisor": return { order: [source] };
          }
        } };
        sessions.set(id, session);
        return session;
      },
    },
    evidence: { async audit({ sessionId, limit }) {
      reads.push(sessionId);
      assert.equal(limit, 500);
      return { chain: { chain_ok: true }, items: [
        { session_id: sessionId, seq: 0, action: "session.created", phase: "performed" },
        ...(sessions.get(sessionId).agent === "brief-verifier" ? [] :
          [{ session_id: sessionId, seq: 1, ...call }]),
      ] };
    } },
  };
  const initial = await runCheckpointedBrief(client, config, { checkpoint });
  if (retry) {
    assert.equal(initial.status, "worker_failed");
    await runCheckpointedBrief(client, config, { checkpoint, resume: true, retryWorkers: [failed] });
  }
  const report = settings => briefUsage(client, config, { checkpoint, priceFile, ...settings });
  return { report, sessions, client, checkpoint, reads };
}

test("includes past workers once, isolates replacement overhead and omits source data", async t => {
  const { report, checkpoint, reads } = await fixture(t, true);
  const before = readFileSync(checkpoint, "utf8");
  const result = await report({ budget: 1 });
  assert.equal(result.partial, false);
  assert.equal(result.currency, "USD");
  assert.equal(result.totals.calls, 5);
  assert.equal(result.totals.promptTokens, 5000);
  assert.equal(result.totals.completionTokens, 2500);
  assert.equal(result.totals.knownCost, 0.02);
  assert.equal(result.replacements.knownCost, 0.004);
  assert.equal(result.roles.find(r => r.role === "worker").usage.calls, 2);
  assert.equal(result.models[0].usage.calls, 5);
  assert.equal(result.sessions[1].previous, true);
  assert.equal(result.sessions[2].attempt, 2);
  assert.deepEqual(result.budget, { limit: 1, state: "below", remaining: 0.98 });
  assert.equal(new Set(reads).size, 6);
  assert.equal(reads.length, 6);
  assert.equal(readFileSync(checkpoint, "utf8"), before);
  assert.doesNotMatch(JSON.stringify(result), /private|alice|credential|question/);
});

test("counts cache, refusals, failures and failovers separately from performed calls", async t => {
  const { report, client } = await fixture(t);
  client.evidence.audit = async ({ sessionId }) => ({
    chain: { chain_ok: true },
    items: [call, { ...call, phase: "planned" }, { ...call, phase: "failed" },
      { ...call, action: "model.failover" }, { ...call, action: "model.cache_hit" },
      { action: "model.budget_refused", phase: "denied" },
    ].map((event, seq) => ({ ...event, seq, session_id: sessionId })),
  });
  const result = await report({ budget: 0.02 });
  for (const key of ["calls", "failed", "cacheHits", "failovers", "refusals"]) {
    assert.equal(result.totals[key], 5);
  }
  assert.equal(result.budget.state, "reached");
  assert.equal(result.totals.knownCost, 0.02);
});

test("unpriced calls and missing provider usage never produce a below-budget verdict", async t => {
  const { report, client } = await fixture(t);
  const unpriced = await report({ priceFile: {}, budget: 4 });
  assert.equal(unpriced.totals.missingPrice, 4);
  assert.equal(unpriced.budget.state, "unknown");
  assert.equal(unpriced.budget.remaining, null);
  const audit = client.evidence.audit;
  client.evidence.audit = async opts => {
    const view = await audit(opts);
    if (view.items[1]) view.items[1].detail = { model: "small", completion_tokens: 2 };
    return view;
  };
  const result = await report({ budget: 1 });
  assert.equal(result.totals.missingUsage, 4);
  assert.equal(result.totals.completionTokens, 8);
  assert.equal(result.partial, true);
  assert.equal(result.budget.state, "unknown");
});

test("active, missing, empty and capped audit windows mark a partial snapshot", async t => {
  const { report, client, sessions } = await fixture(t);
  const ids = [...sessions.keys()];
  sessions.get(ids[0]).status = "running";
  const audit = client.evidence.audit;
  client.evidence.audit = async opts => {
    const view = await audit(opts);
    if (opts.sessionId === ids[1]) throw Object.assign(Error("gone"), { status: 404 });
    if (opts.sessionId === ids[2]) view.items = [];
    if (opts.sessionId === ids[3]) view.items = Array.from({ length: 500 }, (_, seq) =>
      ({ ...view.items[0], seq }));
    return view;
  };
  const result = await report({ budget: 0.001 });
  assert.deepEqual(result.sessions.map(row => row.issues),
    [["active"], ["unavailable"], ["empty_audit"], ["window_limit"], []]);
  assert.equal(result.budget.state, "reached");
  assert.equal(result.budget.remaining, null);
});

test("bad audit identity, sequence, integrity or permissions halt reporting", async t => {
  const { report, client } = await fixture(t);
  const audit = client.evidence.audit;
  for (const change of [view => { view.chain.chain_ok = false; },
    view => { view.items[0].session_id = randomUUID(); },
    view => { view.items.push(view.items[0]); },
    () => { throw Object.assign(Error("denied"), { status: 403 }); }]) {
    client.evidence.audit = async opts => {
      const view = await audit(opts);
      change(view);
      return view;
    };
    await assert.rejects(report());
  }
});

test("duplicate sessions and identity drift are rejected", async t => {
  const { report, checkpoint, sessions } = await fixture(t);
  const first = sessions.values().next().value;
  first.request_id = "wrong";
  await assert.rejects(report(), /identity/);
  const state = JSON.parse(readFileSync(checkpoint));
  state.jobs[1].sessionId = state.jobs[0].sessionId;
  writeFileSync(checkpoint, JSON.stringify(state));
  await assert.rejects(report(), /duplicate/);
});

test("invalid prices, abort and invalid budgets stop before any audit reads", async t => {
  const { report, reads } = await fixture(t);
  for (const budget of [NaN, Infinity, -1, "1"]) await assert.rejects(report({ budget }));
  await assert.rejects(report({ priceFile: { prices: { small: { input_per_mtok: 2 } } } }));
  await assert.rejects(report({ signal: AbortSignal.abort() }), { name: "AbortError" });
  assert.deepEqual(reads, []);
});

test("Fabric transport uses scoped session GETs and recent audit only", async t => {
  const { checkpoint, sessions, client } = await fixture(t);
  let calls = 0;
  const api = new Fabric({ baseUrl: client.baseUrl, token: "mock", fetch: async (url, init) => {
    calls++;
    assert.equal(init.method, "GET");
    assert.equal(init.headers.authorization, "Bearer mock");
    const { pathname, searchParams } = new URL(url);
    if (pathname === "/v1/audit") {
      assert.equal(searchParams.get("limit"), "500");
      return Response.json(await client.evidence.audit({ sessionId: searchParams.get("session_id"), limit: 500 }));
    }
    assert.ok(pathname.startsWith("/v1/sessions/"));
    return Response.json(sessions.get(pathname.split("/").at(-1)));
  } });
  assert.equal((await briefUsage(api, config, { checkpoint, priceFile })).totals.calls, 4);
  assert.equal(calls, 10);
});
