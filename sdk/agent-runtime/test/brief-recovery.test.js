// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { briefStatus, runCheckpointedBrief } from "@zyvor/sentra-agent/workflow";

const options = {
  objective: "private objective", user_id: "alice", approve: () => true,
  sources: ["one", "two"].map(id => ({ id, title: id, text: "private text" })),
};

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "brief-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const checkpoint = join(dir, "state");
  const requests = [], stored = new Map(), reads = [];
  const client = { baseUrl: "http://localhost:9096", sessions: {
    async create({ agent, user_id, input, request_id }) {
      requests.push(request_id);
      const previous = [...stored.values()].find(s => s.request_id === request_id);
      if (previous) return previous;
      const session = { agent, input, id: randomUUID(), user_id, request_id, async result() {
        switch (agent) {
          case "brief-planner": return { tasks: input.sources.map(s => ({ source: s.id, question: "why?" })) };
          case "brief-worker": return { source: input.source.id, claim: "private claim", quote: "text" };
          case "brief-reviewer": return { passed: true };
          case "brief-verifier": return { citations: input.findings.map(f => ({ source: f.source, start: 8, end: 12 })) };
          case "brief-supervisor": return { order: ["two", "one"] };
          default: throw Error("unknown deployment");
        }
      } };
      stored.set(session.id, session);
      return session;
    },
    async get(id) {
      reads.push(id);
      return stored.get(id);
    },
  } };
  const run = (resume, changes, signal) =>
    runCheckpointedBrief(client, { ...options, ...changes }, { checkpoint, resume, signal });
  return { checkpoint, run, client, requests, stored, reads };
}

test("resume reads finished sessions and requests both approvals again", async t => {
  const { run, requests, reads, checkpoint } = setup(t);
  const first = await run(false, { approve: event => event.phase !== "delivery" });
  assert.equal(first.status, "declined");
  const phases = [];
  const result = await run(true, { concurrency: 1, approve: event => { phases.push(event.phase); return true; } });
  assert.deepEqual(phases, ["plan", "delivery"]);
  assert.equal(result.status, "completed");
  assert.equal(requests.length, 6);
  assert.equal(reads.length, 6);
  assert.ok(briefStatus(checkpoint).sessions.every(row => row.status === "completed"));
  assert.doesNotMatch(readFileSync(checkpoint, "utf8"), /private|alice|why\?|localhost/);
  await assert.rejects(run(false), /exists/);
});

test("a lost create response reuses the persisted request ID", async t => {
  const { client, run, requests, stored, checkpoint } = setup(t);
  const create = client.sessions.create;
  client.sessions.create = async req => {
    await create(req);
    throw Error("disconnected");
  };
  await assert.rejects(run(false));
  assert.equal(briefStatus(checkpoint).sessions[0].status, "starting");
  client.sessions.create = create;
  assert.equal((await run(true)).status, "completed");
  assert.equal(requests[0], requests[1]);
  assert.equal(stored.size, 6);
});

test("worker stream interruption reattaches both workers without resubmitting", async t => {
  const { run, client, requests, reads } = setup(t);
  const create = client.sessions.create;
  client.sessions.create = async req => {
    const s = await create(req);
    if (req.input.source?.id === "two") return { ...s, async result() { throw Error("stream closed"); } };
    return s;
  };
  assert.equal((await run(false)).status, "worker_failed");
  assert.equal(requests.length, 3);
  assert.equal((await run(true)).status, "completed");
  assert.equal(reads.length, 3);
  assert.equal(requests.length, 6);
});

test("source, user, agent and endpoint drift fail before reconnection", async t => {
  const { client, run, reads } = setup(t);
  await run(false, { approve: () => false });
  for (const changes of [{ objective: "other" }, { sources: options.sources.slice(0, 1) },
    { user_id: "other" }, { agents: { worker: "another" } }]) {
    await assert.rejects(run(true, changes), /changed/);
  }
  client.baseUrl = "http://other";
  await assert.rejects(run(true), /changed/);
  assert.equal(reads.length, 0);
});

test("wrong session identities and changed results halt before worker launches", async t => {
  const { run, client, requests } = setup(t);
  await run(false, { approve: () => false });
  const get = client.sessions.get;
  for (const patch of [{ input: {} }, { parent_session_id: randomUUID() }, { id: randomUUID() }, { agent: "other" }, { user_id: "other" },
    { request_id: "other" }, { result: async () => ({ tasks: [] }) }]) {
    client.sessions.get = async id => ({ ...await get(id), ...patch });
    await assert.rejects(run(true), e => /identity mismatch|result changed/.test(e.cause.message));
  }
  assert.equal(requests.length, 1);
});

test("lock excludes overlapping resumes and abort releases the checkpoint", async t => {
  const { run, requests } = setup(t);
  const controller = new AbortController();
  await assert.rejects(run(false, { approve: async () => {
    await assert.rejects(run(true), { code: "EEXIST" });
    controller.abort();
    return true;
  } }, controller.signal), { name: "AbortError" });
  assert.equal(requests.length, 1);
  assert.equal((await run(true)).status, "completed");
});

test("corrupt checkpoint references fail before contacting the runtime", async t => {
  const { run, checkpoint, reads } = setup(t);
  await run(false, { approve: () => false });
  const state = JSON.parse(readFileSync(checkpoint));
  state.jobs[0].sessionId = "../agents";
  writeFileSync(checkpoint, JSON.stringify(state));
  await assert.rejects(run(true), /invalid brief checkpoint/);
  assert.deepEqual(reads, []);
});

test("packaged Fabric client reconnects to the saved SSE session after a transport failure", async t => {
  const { Fabric } = await import("@zyvor/sentra-agent");
  const { checkpoint } = setup(t);
  const id = randomUUID();
  const calls = [];
  let record;
  const client = new Fabric({ token: "mock", fetch: async (url, init) => {
    assert.equal(init.headers.authorization, "Bearer mock");
    calls.push([init.method || "GET", new URL(url).pathname]);
    if (init.method === "POST") {
      record = { ...JSON.parse(init.body), id, status: "running" };
      return Response.json(record, { status: 201 });
    }
    if (url.endsWith("/events?after=0")) {
      if (calls.length === 2) return new Response(null, { status: 503 });
      const data = { tasks: options.sources.map(s => ({ source: s.id, question: "why?" })) };
      const event = { seq: 1, session_id: id, kind: "session.result", data };
      return new Response("data: " + JSON.stringify(event) + "\n\n");
    }
    return Response.json({ ...record, status: "completed" });
  } });
  const config = { ...options, approve: () => false };
  await assert.rejects(runCheckpointedBrief(client, config, { checkpoint }), e => /503/.test(e.cause.message));
  const result = await runCheckpointedBrief(client, config, { checkpoint, resume: true });
  assert.equal(result.phase, "plan");
  assert.deepEqual(calls, [
    ["POST", "/v1/sessions"], ["GET", "/v1/sessions/" + id + "/events"],
    ["GET", "/v1/sessions/" + id], ["GET", "/v1/sessions/" + id + "/events"],
  ]);
});
