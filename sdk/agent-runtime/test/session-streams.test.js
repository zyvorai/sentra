// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { Sentra, Session } from "../src/index.js";

function fixture(fetch) {
  const client = new Sentra({ baseUrl: "https://runtime.example/api", token: "test", fetch });
  return new Session(client, { id: "run", status: "running", last_event_seq: 0 });
}

const frame = (seq, kind = "progress", data = null) =>
  "data: " + JSON.stringify({ session_id: "run", seq, kind, data }) + "\n\n";

async function collect(session, options) {
  const events = [];
  for await (const row of session.events(options)) events.push(row);
  return events;
}

test("reads CRLF, multiline JSON and UTF-8 split at every byte with an exclusive cursor", async () => {
  const text = "\ufeff: heartbeat\n\n" + frame(1) + frame(2, "progress", "café ☕").replace(",", ",\ndata: ") + frame(2);
  const bytes = new TextEncoder().encode(text.replaceAll("\n", "\r\n"));
  const session = fixture(async (url, init) => {
    assert.equal(url, "https://runtime.example/api/v1/sessions/run/events?after=1");
    assert.equal(init.headers.authorization, "Bearer test");
    assert.equal(init.redirect, "error");
    return new Response(new ReadableStream({
      start(controller) {
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    }));
  });
  const rows = await collect(session, { after: 1 });
  assert.deepEqual(rows.map(r => r.data), ["café ☕"]);
});

test("early result cancels the live response and preserves false", async () => {
  let cancelled = false;
  const session = fixture(async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode(frame(1, "session.result", false))); },
    cancel() { cancelled = true; },
  })));
  assert.equal(await session.result(), false);
  assert.equal(cancelled, true);
});

test("reads a racing final event once without repeating old events", async () => {
  const calls = [];
  const session = fixture(async (url, init) => {
    calls.push(new URL(url).search);
    assert.ok(!init.method || init.method === "GET");
    if (calls.length === 1) return new Response(frame(4));
    if (calls.length === 2) return Response.json({ id: "run", last_event_seq: 5, status: "completed" });
    return new Response(frame(4, "session.result", "old") + frame(5, "session.result", 0));
  });
  assert.equal(await session.result({ after: 3 }), 0);
  assert.deepEqual(calls, ["?after=3", "", "?after=4"]);
});

test("a missing advertised result cannot trigger an unbounded replay", async () => {
  let calls = 0;
  const session = fixture(async url => {
    assert.ok(++calls <= 4);
    return url.includes("/events") ? new Response("") :
      Response.json({ id: "run", last_event_seq: 2, status: "completed" });
  });
  await assert.rejects(session.result(), /sequence 0/);
  assert.equal(calls, 4);
});

test("preserves the completed-without-output fallback", async () => {
  const session = fixture(async url => url.includes("/events") ? new Response("") :
    Response.json({ id: "run", last_event_seq: 0, status: "completed" }));
  assert.equal(await session.result(), undefined);
});

test("rejects malformed, mismatched, oversized and truncated events", async () => {
  for (const text of [
    "event: error\ndata: private\n\n", "data: private\n\n", frame(1).trimEnd(),
    frame(1).replace('"run"', '"another"'), frame(0), frame(Number.MAX_SAFE_INTEGER + 1),
  ]) {
    await assert.rejects(collect(fixture(async () => new Response(text))), error =>
      !error.message.includes("private") && /event/.test(error.message));
  }
  const session = fixture(async () => new Response(frame(1) + frame(2)));
  assert.equal((await collect(session, { maxEventBytes: frame(1).length })).length, 2);
  await assert.rejects(collect(session, { maxEventBytes: 8 }), /exceeds/);
});

test("invalid options and cancelled waits never start a request", async () => {
  let calls = 0;
  const session = fixture(async () => { calls++; });
  for (const options of [{ after: -1 }, { after: 1.1 }, { after: "2" }, { maxEventBytes: 0 }]) {
    await assert.rejects(collect(session, options), TypeError);
  }
  await assert.rejects(session.result({ signal: AbortSignal.abort() }), { name: "AbortError" });
  assert.equal(calls, 0);
});

test("cancellation reaches the fallback status read", async () => {
  const controller = new AbortController();
  const session = fixture(async (url, init) => {
    assert.equal(init.signal, controller.signal);
    if (url.includes("/events")) return new Response("");
    controller.abort();
    init.signal.throwIfAborted();
  });
  await assert.rejects(session.result({ signal: controller.signal }), { name: "AbortError" });
});

test("report and recording reads are explicit, verification sends the signed object", async () => {
  const calls = [];
  const session = fixture(async (url, init) => {
    calls.push([new URL(url).pathname, init.method, init.body]);
    return Response.json({ valid: false });
  });
  await session.report();
  await session.recording();
  assert.deepEqual(await session.client.evidence.verifyRecording({ bundle: "test" }), { valid: false });
  assert.deepEqual(calls, [
    ["/api/v1/sessions/run/report", "GET", undefined],
    ["/api/v1/sessions/run/recording", "GET", undefined],
    ["/api/v1/recordings/verify", "POST", '{"bundle":"test"}'],
  ]);
});
