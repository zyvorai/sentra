// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { test } from "node:test";
import assert from "node:assert/strict";
import { Sentra, previewCron, reviewSchedules } from "../src/index.js";

const after = "2026-01-01T00:00:00Z";
const id = "11111111-2222-3333-4444-555555555555";
const definition = {
  agent: "reader", input: false, cron: "*/15 * * * *", user_id: "alex",
  bounds: { max_runs: 8, max_duration_secs: 7200, max_no_progress: 2, max_cost: 1.5 },
};
const record = {
  ...definition, id, started_at: after, enabled: true, runs: 1, accumulated_cost: 0.5,
  consecutive_no_progress: 1, next_run_at: "2026-01-01T01:00:00Z", active_session_id: "s",
};

test("UTC conversion, ranges, duplicates, numeric sorting and strict lower bound", () => {
  assert.deepEqual(previewCron("10,2-8/3,2 * * * *", {
    after: "2026-01-01T05:32:59+05:30", count: 3,
  }), ["2026-01-01T00:05:00Z", "2026-01-01T00:08:00Z", "2026-01-01T00:10:00Z"]);
});

test("both day constraints must match and both Sunday numbers work", () => {
  for (const sunday of [0, 7]) {
    assert.deepEqual(previewCron("0 0 1 * " + sunday, { after, count: 2 }),
      ["2026-02-01T00:00:00Z", "2026-03-01T00:00:00Z"]);
  }
});

test("the search horizon resets at each match", () => {
  assert.equal(previewCron("0 0 1 1 *", { after, count: 4 }).at(-1), "2030-01-01T00:00:00Z");
  assert.throws(() => previewCron("0 0 29 2 *", { after, count: 1 }), /366/);
  assert.throws(() => previewCron("* * * * *", { after: "2026-01-01" }));
  for (const count of [-1, 0, 1.5, 1001]) assert.throws(() => previewCron("* * * * *", { count }));
});

test("management sends one authenticated request per operation", async () => {
  const calls = [];
  const client = new Sentra({ token: "test", fetch: async (url, init) => {
    assert.equal(init.headers.authorization, "Bearer test");
    calls.push([init.method, new URL(url).pathname, init.body && JSON.parse(init.body)]);
    if (init.method === "DELETE") return new Response(null, { status: 204 });
    return Response.json(init.method === "GET" ? { items: [record] } : record);
  } });
  assert.deepEqual(await client.schedules.create(definition), record);
  assert.deepEqual(await client.schedules.list(), [record]);
  await client.schedules.delete(id);
  assert.deepEqual(calls, [
    ["POST", "/v1/schedules", definition], ["GET", "/v1/schedules", undefined],
    ["DELETE", "/v1/schedules/" + id, undefined],
  ]);
});

test("bad cron, limits, options and paths never reach the runtime", async () => {
  let sends = 0;
  const client = new Sentra({ fetch: async () => { sends++; } });
  for (const cron of ["@hourly", "0 0 31 2 *", "*/0 * * * *", "0 0 * * 8", "9-2 * * * *",
    "0 0 0 * *", "*/4294967296 * * * *", "1,".repeat(33) + "1 * * * *"]) {
    await assert.rejects(client.schedules.create({ ...definition, cron }));
  }
  for (const bounds of [{ max_cost: Infinity }, { max_runs: 2 ** 32 }, { max_run: 2 },
    { max_duration_secs: 1.1 }, { max_no_progress: false }, [], { max_runs: 0 }]) {
    await assert.rejects(client.schedules.create({ ...definition, bounds }));
  }
  await assert.rejects(client.schedules.create({ ...definition, max_runs: 2 }));
  await assert.rejects(client.schedules.delete("../agents"));
  assert.equal(sends, 0);
});

test("report separates deadlines, pending accounting and eligible collisions without input", () => {
  const { rows, collisions } = reviewSchedules([
    record,
    { ...record, id: "b", bounds: { max_cost: null }, accounted_session_id: "s" },
    { ...record, id: "c", bounds: { max_duration_secs: 3600 } },
    { ...record, id: "d", enabled: false, stopped_reason: "no_progress" },
    { ...record, id: "e", runs: 8, accumulated_cost: 3 },
  ], { now: "2026-01-01T00:30:00Z" });
  assert.deepEqual(collisions, [{ minute: record.next_run_at, ids: [id, "b"] }]);
  assert.deepEqual(rows.map(r => r.state),
    ["scheduled", "scheduled", "expires_before_run", "stopped", "limit_reached"]);
  assert.deepEqual(rows[0].remaining, {
    max_runs: 7, max_duration_secs: 5400, max_cost: 1, max_no_progress: 1,
  });
  assert.equal(rows[0].pending_session_id, "s");
  assert.equal(rows[1].pending_session_id, null);
  assert.deepEqual(rows[1].remaining, {});
  assert.equal(rows[4].reason, "max_runs");
  assert.equal(rows[4].remaining.max_cost, 0);
  assert.ok(!("input" in rows[0]));
  assert.equal(reviewSchedules([record], { now: record.next_run_at }).rows[0].state, "due");
});
