// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { Sentra, reviewBatch } from "../src/index.js";

const digest = "a".repeat(64);
const task = (request_id, agent = "reader", expected_digest_sha256 = digest) =>
  ({ agent, request_id, expected_digest_sha256, input: "secret" });
const record = ({ expected_digest_sha256, ...row }) =>
  ({ ...row, id: "private-id", agent_version: expected_digest_sha256.slice(0, 12) });

test("validate coverage and one full digest per agent before inventory", async () => {
  let calls = 0;
  const { sessions } = new Sentra({ fetch: async () => { calls++; } });
  const plain = { agent: "reader", request_id: "plain" };
  await assert.rejects(sessions.planBatch([plain], { requireVerified: true }), /expected_digest/);
  for (const row of [plain, task("b", "reader", digest.slice(0, 63) + "b"),
    task("b", "other", null), task("b", "other", digest.toUpperCase())]) {
    await assert.rejects(sessions.submitBatch([task("a"), row]), /index 1/);
  }
  assert.equal(calls, 0);
});

test("resume matching inventory and send only verified envelopes for missing agents", async () => {
  const rows = [task("first"), task("next"), task("last", "writer", "b".repeat(64))];
  const writes = [];
  const { sessions } = new Sentra({ fetch: async (url, init) => {
    if (init.method === "GET") return Response.json({ items: [record(rows[0])] });
    const body = JSON.parse(init.body);
    writes.push([new URL(url).pathname, init.redirect, body]);
    return Response.json(record({ ...body.request, expected_digest_sha256: body.expected_digest_sha256 }));
  } });
  const result = await sessions.submitBatch(rows, { requireVerified: true, concurrency: 1 });
  assert.deepEqual(result.map(r => r.state), ["existing", "accepted", "accepted"]);
  assert.deepEqual(writes, rows.slice(1).map(({ expected_digest_sha256, ...request }) =>
    ["/v1/sessions/verified", "error", { expected_digest_sha256, request }]));
  assert.equal(reviewBatch(result).complete, true);
});

test("stale inventory blocks writes even when continuing on errors", async () => {
  const { sessions } = new Sentra({ fetch: async () =>
    Response.json({ items: [{ ...record(task("a")), agent_version: "old" }] }) });
  const result = await sessions.submitBatch([task("a"), task("b")], { stopOnError: false });
  assert.deepEqual(result.map(r => r.state), ["conflict", "skipped"]);
});

test("review isolates drift, unsupported hosts, throttling and uncertain receipts", async () => {
  const codes = [412, 404, 405, 429, 200];
  let writes = 0;
  const { sessions } = new Sentra({ fetch: async (url, init) => {
    if (init.method === "GET") return Response.json({ items: [] });
    return Response.json({ agent: "reader", agent_version: "wrong" }, { status: codes[writes++] });
  } });
  const result = await sessions.submitBatch(codes.map(String).map(id => task(id)),
    { stopOnError: false, concurrency: 1 });
  assert.equal(writes, codes.length);
  assert.deepEqual(reviewBatch(result), {
    total: 5, confirmed: [], changed: [0], blocked: [1, 2], replan: [3, 4], complete: false,
  });
  assert.throws(() => reviewBatch(result.reverse()), /order/);
  assert.throws(() => reviewBatch([{ index: 0, state: "existing" }]), /session ID/);
});
