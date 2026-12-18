// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { test } from "node:test";
import assert from "node:assert/strict";
import { Sentra, previewRegression, reviewFeedback } from "../src/index.js";

const id = "12345678-1234-1234-1234-123456789abc";
const run = { id, agent: "billing", agent_version: "v2", status: "completed", input: "private" };
const vote = {
  id: "first", session_id: id, agent: run.agent, agent_version: run.agent_version,
  rating: "up", user_id: "rater", note: "private", at: "2026-01-01T00:00:00Z",
};
const other = { ...vote, id: "second", rating: "down", user_id: "someone", correction: " INR ",
  at: "2026-01-02T00:00:00Z" };
const path = "/v1/sessions/" + id;

test("feedback endpoints preserve filters, identity and new versus existing evals", async () => {
  const calls = [];
  const client = new Sentra({ token: "mock", fetch: async (url, init) => {
    assert.equal(init.headers.authorization, "Bearer mock");
    calls.push([init.method, url.slice(client.baseUrl.length), init.body && JSON.parse(init.body)]);
    return Response.json(init.method === "GET" ? { items: [vote] } : { id });
  } });
  const api = client.feedback;
  assert.deepEqual(await api.list(), [vote]);
  await api.list({ agent: "a & b", rating: "down" });
  assert.deepEqual(await api.forSession(id), [vote]);
  await api.rate(id, "down", { note: " fix ", correction: " INR ", user_id: "sam" });
  await api.saveAsEval(id);
  await api.saveAsEval(id, { name: "billing" });
  assert.deepEqual(await api.saveAsEval(id, { eval_id: id, case_name: " tax " }), { id });
  assert.deepEqual(calls, [
    ["GET", "/v1/feedback", undefined],
    ["GET", "/v1/feedback?agent=a+%26+b&rating=down", undefined],
    ["GET", path + "/feedback", undefined],
    ["POST", path + "/feedback", { rating: "down", note: "fix", correction: "INR", user_id: "sam" }],
    ["POST", path + "/save-as-eval", {}],
    ["POST", path + "/save-as-eval", { name: "billing" }],
    ["POST", path + "/save-as-eval", { eval_id: id, case_name: "tax" }],
  ]);
});

test("reject invalid paths, misspelled options, sizes and ambiguous destinations before sending", async () => {
  let sent = 0;
  const api = new Sentra({ fetch: async () => { sent++; } }).feedback;
  await assert.rejects(api.forSession("../sessions"));
  await assert.rejects(api.list({ rating: "bad" }));
  await assert.rejects(api.rate(id, "bad"));
  await assert.rejects(api.rate(id, "up", { note: "x".repeat(1001) }));
  await assert.rejects(api.rate(id, "down", { correction: "x".repeat(2001) }));
  for (const opts of [{ eval_id: ".." }, { evalId: id }, { eval_id: id, name: "x" },
    { case_name: " " }, { name: "é".repeat(61) }]) await assert.rejects(api.saveAsEval(id, opts));
  assert.equal(sent, 0);
});

test("review counts distinct sessions per version and hides free text and identity", () => {
  const result = reviewFeedback([vote, other, { ...vote, session_id: "b", agent_version: "v3" }]);
  assert.deepEqual(result.versions, [
    { agent: "billing", agent_version: "v2", sessions: 1, up: 1, down: 1, disputed: 1 },
    { agent: "billing", agent_version: "v3", sessions: 1, up: 1, down: 0, disputed: 0 },
  ]);
  assert.equal(result.sessions[0].corrections, 1);
  assert.doesNotMatch(JSON.stringify(result), /private|rater|INR|someone/);
  assert.throws(() => reviewFeedback([vote, vote]), /duplicate/);
  assert.throws(() => reviewFeedback([vote, { ...other, agent: "x" }]), /conflicting/);
});

test("preview uses last session rating and omits run input", () => {
  assert.deepEqual(previewRegression(run, [vote, other], { cost: 1 }), {
    case_name: "run 12345678", feedback_id: "second", cost_unknown: false,
    checks: [{ kind: "completed" }, { kind: "contains", text: "INR" }],
  });
  const bad = { ...other, correction: undefined };
  assert.throws(() => previewRegression(run, [bad]), /correction/);
  assert.deepEqual(previewRegression({ ...run, status: "failed" }, [bad], { cost: 1 }).checks,
    [{ kind: "completed" }]);
  assert.throws(() => previewRegression(run, [{ ...other, session_id: "another" }]));
  assert.throws(() => previewRegression({ ...run, status: "running" }, []));
});

test("feedback counts Unicode characters but contains checks count bytes", async () => {
  const api = new Sentra({ fetch: async () => Response.json(vote) }).feedback;
  const correction = "😀".repeat(501);
  await api.rate(id, "down", { correction, note: "😀".repeat(1000) });
  assert.throws(() => previewRegression(run, [{ ...other, correction }]), /UTF-8/);
});

test("check target constraints, cost rounding, minimum and missing data", () => {
  assert.equal(previewRegression(run, []).cost_unknown, true);
  for (const [cost, usd] of [[0.001, 0.01], [0.123456, 0.247]]) {
    assert.deepEqual(previewRegression(run, [vote], { cost }).checks[1], { kind: "max_cost", usd });
  }
  assert.throws(() => previewRegression(run, [], { cost: Infinity }));
  const target = { agent: run.agent, cases: [{ name: "tax" }] };
  assert.throws(() => previewRegression(run, [], { target, case_name: " tax " }), /duplicate/);
  assert.throws(() => previewRegression(run, [], { target: { ...target, agent: "x" } }));
  assert.throws(() => previewRegression(run, [], { target: { ...target, cases: Array(50) } }));
});

test("conflicts propagate without retrying a save", async () => {
  let attempts = 0;
  const api = new Sentra({ fetch: async () => {
    attempts++;
    return Response.json({ error: "duplicate" }, { status: 409 });
  } }).feedback;
  await assert.rejects(api.saveAsEval(id), { status: 409 });
  assert.equal(attempts, 1);
});
