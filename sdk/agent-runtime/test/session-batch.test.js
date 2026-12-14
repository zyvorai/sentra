// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { Fabric } from "../src/index.js";

const request = (request_id, overrides = {}) => ({
  agent: "reader", request_id, input: { doc: "private-input" }, ...overrides,
});
const session = (row, overrides = {}) => ({
  ...row, id: "session-" + row.request_id, input: row.input ?? null, ...overrides,
});
const requests = () => [request("one"), request("two"), request("three")];

function fixture(items, create = row => Response.json(session(row))) {
  const writes = [];
  const client = new Fabric({
    token: "private-token",
    fetch: async (url, init) => {
      assert.equal(new URL(url).pathname, "/v1/sessions");
      assert.equal(init.headers.authorization, "Bearer private-token");
      if (init.method === "GET") return Response.json({ items });
      assert.equal(init.method, "POST");
      assert.equal(init.redirect, "error");
      const row = JSON.parse(init.body);
      writes.push(row);
      return create(row);
    },
  });
  return { api: client.sessions, writes };
}

test("rejects batch mistakes before issuing even a list request", async () => {
  let calls = 0;
  const api = new Fabric({ fetch: async () => { calls++; } }).sessions;
  for (const fields of [
    { request_id: "bad key" }, { request_id: "a".repeat(129) }, { agent: "" },
    { input: [NaN] }, { input: new Date() }, { input: 2 ** 53 }, { user_id: "a..b" },
    { start_policy: "warm" }, { ttl_seconds: -1 }, { typo: 1 },
  ]) {
    await assert.rejects(api.submitBatch([...requests(), request("bad", fields)]), TypeError);
  }
  for (const concurrency of [0, 33, true, 2.5]) {
    await assert.rejects(api.submitBatch(requests(), { concurrency }), TypeError);
  }
  await assert.rejects(api.planBatch([request("key"), request("key")]), /duplicate/);
  assert.deepEqual(await api.submitBatch([]), []);
  assert.equal(calls, 0);
});

test("planning accepts reordered object fields and scopes keys to an agent", async () => {
  const row = request("one", { input: { a: [true, 1], b: null } });
  const { api, writes } = fixture([session(row, { input: { b: null, a: [true, 1] } })]);
  const plan = await api.planBatch([row, request("one", { agent: "writer" })]);
  assert.deepEqual(plan.map(r => r.state), ["existing", "missing"]);
  assert.equal(plan[0].session_id, "session-one");
  assert.deepEqual(writes, []);
});

test("ambiguous or incompatible inventory blocks the entire batch", async () => {
  const row = request("one", { input: true, user_id: "alice" });
  for (const items of [
    [session(row, { input: 1 })], [session(row, { user_id: "bob" })],
    [session(row, { start_policy: "cold-only" })], [session(row, { parent_session_id: "p" })],
    [session(row), session(row)],
  ]) {
    const { api, writes } = fixture(items);
    const out = await api.submitBatch([row, request("next")], { stopOnError: false });
    assert.deepEqual(out.map(r => r.state), ["conflict", "skipped"]);
    assert.equal(out[0].session_id, null);
    assert.deepEqual(writes, []);
  }
});

test("matches explicit TTL against the stored expiry and admission time", async () => {
  const row = request("one", { ttl_seconds: 60 });
  const { api } = fixture([session(row, {
    created_at: "2026-01-01T00:00:00Z", expires_at: "2026-01-01T00:01:00Z",
  })]);
  assert.equal((await api.planBatch([row]))[0].state, "existing");
  row.ttl_seconds = 30;
  assert.equal((await api.planBatch([row]))[0].state, "conflict");
});

test("a lost reply can be reconciled without another POST for the accepted request", async () => {
  const items = [];
  const { api, writes } = fixture(items, row => {
    items.push(session(row));
    if (row.request_id === "one") throw new Error("private-error");
    return Response.json(session(row));
  });
  const first = await api.submitBatch(requests(), { concurrency: 1 });
  assert.deepEqual(first.map(r => r.state), ["unknown", "skipped", "skipped"]);
  assert.doesNotMatch(JSON.stringify(first), /private/);
  const next = await api.submitBatch(requests());
  assert.deepEqual(next.map(r => r.state), ["existing", "accepted", "accepted"]);
  assert.deepEqual(writes.map(r => r.request_id), ["one", "two", "three"]);
});

test("collects rejection, ambiguous status and mismatched reply without returning error contents", async () => {
  const { api } = fixture([], row => {
    if (row.request_id === "three") return Response.json(session(row, { agent: "other" }));
    return Response.json({ error: "private-error" }, { status: row.request_id === "one" ? 409 : 503 });
  });
  const out = await api.submitBatch(requests(), { stopOnError: false });
  assert.deepEqual(out.map(r => r.state), ["rejected", "unknown", "unknown"]);
  assert.deepEqual(out.map(r => r.http_status), [409, 503, null]);
  assert.doesNotMatch(JSON.stringify(out), /private/);
});

test("abort stops queued work and preserves the in-flight response", async () => {
  const stop = new AbortController();
  const { api, writes } = fixture([], row => {
    stop.abort();
    return Response.json(session(row));
  });
  const out = await api.submitBatch(requests(), { signal: stop.signal, concurrency: 1 });
  assert.deepEqual(out.map(r => r.state), ["accepted", "skipped", "skipped"]);
  assert.equal(writes.length, 1);
});

test("snapshots inputs and preserves order at the requested concurrency", async () => {
  let active = 0;
  let peak = 0;
  const { api, writes } = fixture([], async row => {
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setTimeout(resolve, row.request_id === "one" ? 20 : 2));
    active--;
    return Response.json(session(row));
  });
  const rows = requests();
  const pending = api.submitBatch(rows, { concurrency: 2 });
  rows[0].input.doc = "changed";
  const out = await pending;
  assert.equal(peak, 2);
  assert.equal(writes[0].input.doc, "private-input");
  assert.deepEqual(out.map(r => r.session_id), ["session-one", "session-two", "session-three"]);
});

test("unusable inventory never falls through to creation", async () => {
  const { api, writes } = fixture(null);
  await assert.rejects(api.submitBatch(requests()), /inventory/);
  assert.deepEqual(writes, []);
});
