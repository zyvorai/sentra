// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import {
  analyzeMission, reviewMissionFunding, missionUsage, MissionBudgetError, missionSnapshot, previewMission, renderMissionDashboard, runMission,
} from "@zyvor/sentra-agent/workflow";

const fixed = JSON.parse(readFileSync(new URL("../examples/mission-fixed.json", import.meta.url)));
const priceFile = JSON.parse(readFileSync(new URL("../examples/mission-prices.json", import.meta.url)));
const spend = { priceFile, limitMicros: 10000, reserveMicros: 5000 };
const config = { ...fixed, tasks: fixed.tasks.slice(0, 1), spend };

function fixture(t, opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), "mission-budget-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const checkpoint = join(dir, "run");
  const sessions = new Map(), calls = [], audits = [];
  const client = { baseUrl: "http://localhost:9096", sessions: {
    async get(id) { return sessions.get(id); },
    async create(req) {
      calls.push(req);
      const prior = [...sessions.values()].find(s => s.request_id === req.request_id);
      if (prior) return prior;
      const id = randomUUID();
      const session = { ...req, id, status: "completed", async result() {
        await opts.wait?.(req);
        if (opts.fail && req.request_id.endsWith(":worker:risks:0")) {
          session.status = "failed";
          throw Error("failed");
        }
        if (req.agent === "planner") return { tasks: config.tasks };
        if (req.agent === fixed.reviewer) return { passed: true };
        return "private text";
      } };
      sessions.set(id, session);
      if (opts.lost && calls.length === 1) throw Error("lost response");
      return session;
    },
  }, evidence: {
    async audit({ sessionId }) {
      audits.push(sessionId);
      return { chain: { chain_ok: true }, items: [{
        session_id: sessionId, seq: 1, action: "model.call", phase: "performed",
        detail: { model: opts.model ?? "example-model", prompt_tokens: opts.tokens ?? 1000, completion_tokens: 0 },
      }] };
    },
  } };
  const run = (source = config, options = {}) => runMission(client, source,
    { checkpoint, approve: () => true, ...options });
  return { run, checkpoint, calls, audits, client, view: () => missionSnapshot(checkpoint) };
}

function paused(reason) {
  return error => error instanceof MissionBudgetError && error.reason === reason;
}

test("preview validates price card and integer reservations without exposing rates", () => {
  assert.deepEqual(previewMission(config).spend, { currency: "USD", limitMicros: 10000, reserveMicros: 5000 });
  const { spend: forecast } = analyzeMission(config);
  assert.equal(forecast.parallelReservations, 2);
  assert.equal(forecast.fullPlanFitsAtReserve, false);
  for (const value of [null, {}, { limitMicros: 0 }, { reserveMicros: 0.1 }, { reserveMicros: 10001 },
    { priceFile: { currency: "USD", prices: {} } }, { priceFile: { ...priceFile, currency: "<script>" } },
    { extra: 2 }]) {
    assert.throws(() => previewMission({ ...config, spend: value && Object.keys(value).length ? { ...spend, ...value } : value }));
  }
});

test("settles each charge once and rechecks the audit on resume", async t => {
  const { run, checkpoint, calls, audits, view } = fixture(t);
  assert.equal((await run()).status, "completed");
  assert.equal(view().spend.spentMicros, 4000);
  assert.equal(view().spend.reservedMicros, 0);
  assert.match(renderMissionDashboard(checkpoint), /0.004000 recorded/);
  const state = JSON.parse(readFileSync(checkpoint));
  state.monitor.spend.spentMicros = 0;
  writeFileSync(checkpoint, JSON.stringify(state));
  await run(config, { resume: true });
  assert.equal(view().spend.spentMicros, 4000);
  assert.equal(calls.length, 2);
  assert.equal(audits.length, 4);
  await assert.rejects(run(fixed, { resume: true }), /mismatch/);
});

test("two concurrent tasks cannot spend the same reservation", async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { run, calls, view } = fixture(t, { wait: () => gate, tokens: 2500 });
  const pending = run({ ...fixed, spend: { ...spend, limitMicros: 5000 } });
  await setImmediate();
  try {
    assert.equal(calls.length, 1);
    assert.equal(view().spend.reservedMicros, 5000);
  } finally {
    release();
  }
  await assert.rejects(pending, paused("limit_reached"));
  assert.equal(calls.length, 1);
  assert.equal(view().phase, "budget_paused");
});

test("unused reservations return to waiting tasks", { timeout: 3000 }, async t => {
  const { run, calls, view } = fixture(t, { tokens: 100 });
  const result = await run({ ...fixed, spend: { ...spend, limitMicros: 6500 } });
  assert.equal(result.status, "completed");
  assert.equal(calls.length, 6);
  assert.equal(view().spend.spentMicros, 1200);
});

test("failed worker is billed before retry admission", async t => {
  const { run, calls, view } = fixture(t, { fail: true, tokens: 3000 });
  await assert.rejects(run({ ...config, maxRetries: 1 }), paused("insufficient_reserve"));
  assert.equal(calls.length, 1);
  assert.equal(view().spend.spentMicros, 6000);
});

test("planner spending prevents worker dispatch even after plan approval", async t => {
  const { tasks, ...rest } = config;
  const { run, calls, view } = fixture(t, { tokens: 6000 });
  await assert.rejects(run({ ...rest, planner: "planner" }), paused("limit_reached"));
  assert.equal(calls.length, 1);
  assert.equal(view().spend.spentMicros, 12000);
});

test("unknown model blocks new work until retained evidence is complete", async t => {
  const opts = { model: "missing" };
  const { run, calls, checkpoint } = fixture(t, opts);
  await assert.rejects(run(), paused("incomplete_audit"));
  assert.equal(calls.length, 1);
  assert.match(renderMissionDashboard(checkpoint), /Paused by spending policy/);
  opts.model = "example-model";
  assert.equal((await run(config, { resume: true })).status, "completed");
  assert.equal(calls.length, 2);
});

test("lost response keeps the original request ID and does not double reserve", async t => {
  const { run, calls, view } = fixture(t, { lost: true });
  await assert.rejects(run(), /lost response/);
  assert.equal(view().spend.reservedMicros, 5000);
  await run(config, { resume: true });
  assert.equal(calls[0].request_id, calls[1].request_id);
  assert.equal(view().spend.spentMicros, 4000);
});

test("unverified audits stop before a reviewer can be created", async t => {
  const { run, client, calls } = fixture(t);
  client.evidence.audit = async () => ({ chain: { chain_ok: false }, items: [] });
  await assert.rejects(run(), /unverified/);
  assert.equal(calls.length, 1);
});

test("unguarded missions require no audit access", async t => {
  const { run, client, view } = fixture(t);
  delete client.evidence;
  assert.equal((await run(fixed)).status, "completed");
  assert.equal(view().spend, undefined);
});

test("usage defaults to the guarded rate card and the policy cannot be removed on resume", async t => {
  const { run, client, checkpoint } = fixture(t);
  await run();
  const data = await missionUsage(client, config, { checkpoint });
  assert.equal(data.currency, "USD");
  assert.equal(data.totals.knownCost, 0.004);
  const { spend, ...unguarded } = config;
  await assert.rejects(run(unguarded, { resume: true }), /mismatch/);
  await assert.rejects(run({ ...config, spend: { ...spend, limitMicros: 20000 } }, { resume: true }), /mismatch/);
});

test("dashboard rejects altered budget metadata", async t => {
  const { run, checkpoint } = fixture(t);
  await run();
  const state = JSON.parse(readFileSync(checkpoint));
  state.monitor.spend.currency = "<script>";
  writeFileSync(checkpoint, JSON.stringify(state));
  assert.throws(() => renderMissionDashboard(checkpoint), /invalid mission dashboard/);
});

async function pausedRun(t) {
  const opts = { tokens: 3000 };
  const setup = fixture(t, opts);
  await assert.rejects(setup.run(), paused("insufficient_reserve"));
  const proposed = { ...config, spend: { ...spend, limitMicros: 16000 } };
  const review = (options = {}, next = proposed) => reviewMissionFunding(setup.client, config, next,
    { checkpoint: setup.checkpoint, ...options });
  return { ...setup, opts, proposed, review };
}

test("preview rebuilds spend, shows shortfalls and leaves the checkpoint untouched", async t => {
  const { review, checkpoint, calls } = await pausedRun(t);
  const state = JSON.parse(readFileSync(checkpoint));
  state.monitor.spend.spentMicros = 1;
  writeFileSync(checkpoint, JSON.stringify(state));
  const before = readFileSync(checkpoint);
  const next = { ...config, spend: { ...spend, limitMicros: 10500 } };
  const preview = await review({}, next);
  assert.equal(preview.status, "preview");
  assert.equal(preview.minimumMicros, 11000);
  assert.equal(preview.shortfallMicros, 500);
  assert.equal(preview.availableReservations, 0);
  assert.doesNotMatch(JSON.stringify(preview), /private text|migration|example-model/);
  await assert.rejects(review({ approve: () => assert.fail("insufficient") }, next), /cannot cover/);
  assert.deepEqual(readFileSync(checkpoint), before);
  assert.equal(calls.length, 1);
});

test("approval rebinds the checkpoint without dispatch, then resume only creates the reviewer", async t => {
  const { review, run, calls, view, proposed, checkpoint, client } = await pausedRun(t);
  const runId = view().runId;
  const result = await review({ approve: proposal => {
    assert.equal(proposal.increaseMicros, 6000);
    assert.equal(proposal.availableReservations, 2);
    proposal.toMicros = 90000;
    return true;
  } });
  assert.equal(result.status, "approved");
  assert.equal(view().phase, "funded");
  assert.equal(view().spend.limitMicros, 16000);
  assert.equal(calls.length, 1);
  assert.match(renderMissionDashboard(checkpoint), /Approved limit increases/);
  await assert.rejects(run(config, { resume: true }), /mismatch/);
  await assert.rejects(review({ approve: () => true }), /mismatch/);
  const decisions = [];
  const resumed = await run(proposed, { resume: true, approve: d => { decisions.push(d.phase); return true; } });
  assert.equal(resumed.runId, runId);
  assert.equal(resumed.status, "completed");
  assert.deepEqual(decisions, ["plan", "delivery"]);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].agent, config.reviewer);
  assert.equal(view().funding[0].spentMicros, 6000);
  assert.equal((await missionUsage(client, proposed, { checkpoint })).totals.calls, 2);
});

test("decline, callback failure and cancellation preserve the current policy and release the lock", async t => {
  const { review, checkpoint } = await pausedRun(t);
  const before = readFileSync(checkpoint);
  for (const answer of ["yes", false, null]) {
    assert.equal((await review({ approve: () => answer })).status, "declined");
  }
  await assert.rejects(review({ approve: () => { throw Error("dialog closed"); } }), /dialog closed/);
  const controller = new AbortController();
  await assert.rejects(review({ signal: controller.signal, approve: () => {
    controller.abort();
    return true;
  } }), /abort/i);
  assert.deepEqual(readFileSync(checkpoint), before);
  assert.equal((await review({ approve: () => true })).status, "approved");
});

test("review excludes other writers and refuses stale charges after approval", async t => {
  const { review, run, opts, checkpoint } = await pausedRun(t);
  const before = readFileSync(checkpoint);
  await assert.rejects(review({ approve: async () => {
    await assert.rejects(run(config, { resume: true }), { code: "EEXIST" });
    opts.tokens++;
    return true;
  } }), /charges changed/);
  assert.deepEqual(readFileSync(checkpoint), before);
});

test("refuses changed checkpoint during review", async t => {
  const { review, checkpoint } = await pausedRun(t);
  await assert.rejects(review({ approve: () => {
    const state = JSON.parse(readFileSync(checkpoint));
    state.monitor.phase = "interrupted";
    writeFileSync(checkpoint, JSON.stringify(state));
    return true;
  } }), /checkpoint changed/);
  assert.equal(JSON.parse(readFileSync(checkpoint)).monitor.phase, "interrupted");
});

test("rejects changes to the task, rates, reservation or schedule before remote reads", async t => {
  const { review, proposed, audits } = await pausedRun(t);
  const count = audits.length;
  for (const next of [config, { ...proposed, schedule: "ready" }, { ...proposed, objective: "changed" },
    { ...proposed, spend: { ...proposed.spend, reserveMicros: 1 } },
    { ...proposed, spend: { ...proposed.spend, priceFile: { ...priceFile, currency: "INR" } } }]) {
    await assert.rejects(review({}, next), /higher|only/);
  }
  assert.equal(audits.length, count);
});

test("missing audit evidence and non-budget phases cannot authorize funding", async t => {
  const { review, opts } = await pausedRun(t);
  opts.model = "unpriced";
  await assert.rejects(review({ approve: () => true }), paused("incomplete_audit"));
  const { run, client, checkpoint } = fixture(t);
  await run();
  const proposed = { ...config, spend: { ...spend, limitMicros: 20000 } };
  await assert.rejects(reviewMissionFunding(client, config, proposed, { checkpoint }), /paused/);
});

test("successive approvals retain ordered history across resumes", async t => {
  const { client, run, checkpoint, calls, view } = fixture(t, { tokens: 3000 });
  let current = { ...fixed, concurrency: 1, spend };
  for (const limitMicros of [16000, 50000]) {
    await assert.rejects(run(current, { resume: current.spend !== spend }), MissionBudgetError);
    const next = { ...current, spend: { ...spend, limitMicros } };
    await reviewMissionFunding(client, current, next, { checkpoint, approve: () => true });
    current = next;
  }
  assert.equal((await run(current, { resume: true })).status, "completed");
  assert.equal(calls.length, 6);
  assert.deepEqual(view().funding.map(e => e.toMicros), [16000, 50000]);
  const state = JSON.parse(readFileSync(checkpoint));
  state.funding[0].approvedAt = "<script>";
  writeFileSync(checkpoint, JSON.stringify(state));
  assert.throws(view, /invalid mission funding history/);
});

test("funding CLI preview uses only scoped GETs and apply requires a terminal", async t => {
  const { client, run, checkpoint, calls } = fixture(t, { tokens: 3000 });
  const reads = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, client.baseUrl);
    reads.push([req.method, url.pathname]);
    const value = url.pathname === "/v1/audit"
      ? await client.evidence.audit({ sessionId: url.searchParams.get("session_id") })
      : await client.sessions.get(url.pathname.split("/").pop());
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(value));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  client.baseUrl = "http://127.0.0.1:" + server.address().port;
  await assert.rejects(run(), paused("insufficient_reserve"));
  const before = readFileSync(checkpoint);
  const current = checkpoint + ".json", higher = checkpoint + ".higher.json";
  writeFileSync(current, JSON.stringify(config));
  writeFileSync(higher, JSON.stringify({ ...config, spend: { ...spend, limitMicros: 16000 } }));
  const cli = fileURLToPath(new URL("../examples/mission-funding.mjs", import.meta.url));
  const invoke = command => promisify(execFile)(process.execPath, [cli, command, current, higher, checkpoint],
    { env: { ...process.env, SENTRA_AGENT_URL: client.baseUrl, SENTRA_AGENT_TOKEN: "mock" } });
  const { stdout } = await invoke("preview");
  assert.equal(JSON.parse(stdout).minimumMicros, 11000);
  await assert.rejects(invoke("apply"), /Interactive approval required/);
  assert.equal(reads.length, 2);
  assert.match(reads[0][1], /^\/v1\/sessions\//);
  assert.equal(reads[1][1], "/v1/audit");
  assert.ok(reads.every(([method]) => method === "GET"));
  assert.deepEqual(readFileSync(checkpoint), before);
  assert.equal(calls.length, 1);
});
