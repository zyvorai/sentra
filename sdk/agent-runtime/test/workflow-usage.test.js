// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { workflowStatus, fundWorkflowRetry, retryWorkflow, runWorkflow, workflowUsage } from "@zyvor/sentra-agent/workflow";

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
  return { client, records, calls, usage, resume, next, root };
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

const spend = { priceFile, limitMicros: 1250000, reserveMicros: 500000, agents: { writer: 250000 } };

test("funding previews, admits exact reserve and leaves execution for resume", async t => {
  const { client, root, records } = await fixture(t);
  const destination = root + ".approved";
  const options = { checkpoint: root, policy, spend };
  const preview = await fundWorkflowRetry(client, plan, options);
  assert.equal(preview.status, "preview");
  assert.equal(preview.spentMicros, 1000000);
  assert.equal(preview.projectedMicros, 1250000);
  assert.equal(preview.remainingMicros, 0);
  assert.deepEqual(preview.agents, [{ agent: "writer", sessions: 1, reservedMicros: 250000 }]);
  assert.doesNotMatch(JSON.stringify(preview), /private-|secret|alice/);
  const before = readFileSync(root);
  const approved = await fundWorkflowRetry(client, plan, { ...options, destination });
  assert.equal(approved.status, "prepared");
  assert.equal(records.size, 2);
  assert.deepEqual(readFileSync(root), before);
  await assert.rejects(fundWorkflowRetry(client, plan, { ...options, destination }), { code: "EEXIST" });
  const result = await runWorkflow(client, plan, { checkpoint: destination, policy, resume: true });
  assert.equal(result.runId, approved.runId);
  assert.equal(records.size, 3);
});

test("insufficient funds, pending siblings and missing audit data cannot publish", async t => {
  const { client, root, next, resume } = await fixture(t);
  const destination = root + ".blocked";
  const review = overrides => fundWorkflowRetry(client, plan, {
    checkpoint: root, policy, spend, destination, ...overrides,
  });
  const short = await review({ spend: { ...spend, limitMicros: 1249999 } });
  assert.equal(short.remainingMicros, -1);
  assert.deepEqual(short.reasons, ["insufficient_reserve"]);
  assert.deepEqual((await review({ history: [next] })).reasons, ["unsettled"]);
  await resume();
  const combined = await review({ history: [next] });
  assert.equal(combined.spentMicros, 1500000);
  assert.equal(combined.status, "blocked");
  client.evidence.audit = async () => ({ chain: { chain_ok: true }, items: [] });
  const unknown = await review();
  assert.deepEqual(unknown.reasons, ["incomplete_audit"]);
  assert.equal(unknown.projectedMicros, null);
  assert.equal(existsSync(destination), false);
});

test("invalid funding inputs and stale checkpoints fail without publishing", async t => {
  const { client, calls, root } = await fixture(t);
  const destination = root + ".stale";
  const review = overrides => fundWorkflowRetry(client, plan, {
    checkpoint: root, policy, spend, destination, ...overrides,
  });
  for (const change of [{ agents: { unknown: 10 } }, { limitMicros: 1.5 },
    { reserveMicros: 0 }, { priceFile: {} }, { extra: 3 }]) {
    await assert.rejects(review({ spend: { ...spend, ...change } }), TypeError);
  }
  await assert.rejects(review({ history: [root] }), /distinct/);
  await assert.rejects(review({ policy: undefined }), /policy/);
  assert.deepEqual(calls, []);
  const audit = client.evidence.audit;
  client.evidence.audit = async args => {
    const state = JSON.parse(readFileSync(root));
    state.jobs[0].value = "changed";
    writeFileSync(root, JSON.stringify(state));
    return audit(args);
  };
  await assert.rejects(review(), /changed during funding/);
  assert.equal(existsSync(destination), false);
  assert.equal(existsSync(root + ".lock"), false);
  assert.equal(existsSync(destination + ".lock"), false);
});

test("agent limits include prior charges and reserve only newly scheduled work", async t => {
  const { client, root } = await fixture(t);
  const destination = root + ".limited";
  const review = agentLimitsMicros => fundWorkflowRetry(client, plan, {
    checkpoint: root, policy, spend: { ...spend, agentLimitsMicros }, destination,
  });
  const blocked = await review({ reader: 499999, writer: 749999 });
  assert.deepEqual(blocked.reasons, ["agent_limit"]);
  assert.deepEqual(blocked.agentBudgets.map(row => row.remainingMicros), [-1, -1]);
  assert.equal(blocked.agentBudgets[0].reservedMicros, 0);
  assert.equal(existsSync(destination), false);
  for (const invalid of [{ unknown: 1 }, { writer: -1 }, { writer: 0.5 }, null]) {
    await assert.rejects(review(invalid), /agent spending limit/);
  }
  assert.equal((await review({ reader: 500000, writer: 750000 })).status, "prepared");
});

test("changed rate settings or observed usage invalidate an expected preview", async t => {
  const { client, root } = await fixture(t);
  const destination = root + ".bound";
  const options = { checkpoint: root, policy, spend: { ...spend, limitMicros: 2000000 } };
  const { reviewHash } = await fundWorkflowRetry(client, plan, options);
  const prepare = changes => fundWorkflowRetry(client, plan, {
    ...options, expectedReviewHash: reviewHash, destination, ...changes,
  });
  await assert.rejects(prepare({ expectedReviewHash: "invalid" }), /review hash/);
  const changed = await prepare({ spend: { ...options.spend, limitMicros: 3000000 } });
  assert.deepEqual(changed.reasons, ["review_changed"]);
  const audit = client.evidence.audit;
  client.evidence.audit = async args => {
    const view = await audit(args);
    view.items[0].detail.prompt_tokens++;
    return view;
  };
  assert.deepEqual((await prepare()).reasons, ["review_changed"]);
  assert.equal(existsSync(destination), false);
  client.evidence.audit = audit;
  const approved = await prepare();
  assert.equal(approved.status, "prepared");
  assert.deepEqual(workflowStatus(destination).fundingReview, {
    reviewHash, currency: "USD", spentMicros: 1000000, reservedMicros: 250000, limitMicros: 2000000,
  });
  await runWorkflow(client, plan, { checkpoint: destination, policy, resume: true });
  assert.equal(workflowStatus(destination).fundingReview.reviewHash, reviewHash);
});

test("spending settings are stable across asynchronous audit reads", async t => {
  const { client, root } = await fixture(t);
  const settings = { ...spend, agentLimitsMicros: { writer: 749999 } };
  const promise = fundWorkflowRetry(client, plan, { checkpoint: root, policy, spend: settings });
  settings.agentLimitsMicros.writer = 999999;
  assert.deepEqual((await promise).reasons, ["agent_limit"]);
});
