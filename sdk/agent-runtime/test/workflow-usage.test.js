// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { retryWorkflow, runWorkflow, workflowUsage } from "@zyvor/sentra-agent/workflow";

const plan = { steps: [
  { id: "source", agent: "reader", input: "secret", user_id: "alice" },
  { id: "review", agent: "writer", needs: ["source"], collect: ["source"] },
] };
const policy = { maxActive: 1 };
const priceFile = { currency: "USD", prices: { demo: { input_per_mtok: 1, output_per_mtok: 2 } } };

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "workflow-usage-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "original"), next = join(dir, "next");
  const records = new Map(), calls = [];
  const client = {
    baseUrl: "http://localhost",
    sessions: {
      async create(request) {
        const id = "private-" + records.size;
        const status = records.size === 1 ? "failed" : "completed";
        const session = { ...request, id, status, async *events() {
          yield { kind: status === "failed" ? "session.failed" : "session.result", data: "secret-value" };
        } };
        records.set(id, session);
        return session;
      },
      async get(id) { calls.push(id); return records.get(id); },
    },
    evidence: {
      async audit({ sessionId, limit }) {
        assert.equal(limit, 500);
        return { chain: { chain_ok: true }, items: [{
          seq: 1, session_id: sessionId, action: "model.call", phase: "performed",
          detail: { model: "demo", prompt_tokens: 100000, completion_tokens: 200000, input: "secret" },
        }] };
      },
    },
  };
  await runWorkflow(client, plan, { checkpoint: root, policy });
  retryWorkflow(client, plan, { checkpoint: root, policy, destination: next });
  const resume = () => runWorkflow(client, plan, { checkpoint: next, policy, resume: true });
  const usage = settings => workflowUsage(client, plan, {
    checkpoints: [next, root], policy, priceFile, budget: 2, ...settings,
  });
  return { client, records, calls, usage, resume, next };
}

test("charge one source and two review attempts across reversed checkpoint order", async t => {
  const { usage, resume, calls } = await fixture(t);
  await resume();
  const report = await usage();
  assert.deepEqual(calls, ["private-0", "private-1", "private-2"]);
  assert.equal(report.totals.knownCost, 1.5);
  assert.equal(report.retries.knownCost, 0.5);
  assert.equal(report.steps.find(item => item.step === "review").usage.calls, 2);
  assert.equal(report.agents.find(item => item.agent === "reader").sessions, 1);
  assert.deepEqual(report.runs.map(item => item.sessions), [2, 1]);
  assert.equal(report.models[0].usage.promptTokens, 300000);
  assert.equal(report.settled, true);
  assert.deepEqual(report.budget, { state: "below", remaining: 0.5, limit: 2 });
  assert.equal((await usage({ budget: 1.5 })).budget.state, "reached");
  assert.doesNotMatch(JSON.stringify(report), /secret|alice|private-|workflow:/);
});

test("pending work, missing prices and unavailable sessions leave budget uncertain", async t => {
  const { usage, resume, client } = await fixture(t);
  const pending = await usage();
  assert.equal(pending.settled, false);
  assert.equal(pending.budget.state, "unknown");
  await resume();
  const missing = await usage({ priceFile: {} });
  assert.equal(missing.partial, true);
  assert.equal(missing.totals.missingPrice, 3);
  assert.equal(missing.budget.remaining, null);
  client.sessions.get = async () => { throw Object.assign(new Error("gone"), { status: 404 }); };
  const gone = await usage();
  assert.equal(gone.budget.state, "unknown");
  assert.deepEqual(gone.sessions[0].issues, ["unavailable"]);
});

test("reject incomplete lineage, different endpoint and policy before audit reads", async t => {
  const { usage, next, calls, client } = await fixture(t);
  await assert.rejects(usage({ checkpoints: [next] }), /history/);
  await assert.rejects(usage({ policy: undefined }), /policy/);
  await assert.rejects(usage({ signal: AbortSignal.abort() }), /abort/i);
  await assert.rejects(usage({ budget: -1 }), /budget/);
  client.baseUrl = "http://elsewhere";
  await assert.rejects(usage(), /endpoint/);
  assert.deepEqual(calls, []);
});

test("fail closed on changed collected inputs, foreign ownership and unverifiable audits", async t => {
  const { usage, client, records } = await fixture(t);
  const source = records.get("private-0");
  source.user_id = "bob";
  await assert.rejects(usage(), /identity mismatch/);
  source.user_id = "alice";
  const review = records.get("private-1");
  review.input.results.source = "different";
  await assert.rejects(usage(), /identity mismatch/);
  review.input.results.source = "secret-value";
  client.evidence.audit = async () => ({ items: [], chain: { chain_ok: false } });
  await assert.rejects(usage(), /unverified/);
});
