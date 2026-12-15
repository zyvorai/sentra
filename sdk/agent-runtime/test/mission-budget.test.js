// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import {
  analyzeMission, missionUsage, MissionBudgetError, missionSnapshot, previewMission, renderMissionDashboard, runMission,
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
