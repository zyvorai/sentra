// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { briefStatus, inspectBriefWorkers, runCheckpointedBrief } from "@zyvor/sentra-agent/workflow";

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

// Simulate a runtime that retains terminal sessions and deduplicates POSTs.
async function failedWorkers(t, failures = { two: "failed" }) {
  const fixture = setup(t);
  const { client, checkpoint, run } = fixture;
  const create = client.sessions.create;
  const workers = [];
  const remaining = new Map(Object.entries(failures));
  client.sessions.create = async req => {
    const session = await create(req);
    if (req.agent === "brief-worker" && !workers.includes(session)) {
      workers.push(session);
      session.status = remaining.get(req.input.source.id) ?? "completed";
      if (session.status !== "completed") {
        session.result = async () => { throw Error("private failure detail"); };
      }
    }
    return session;
  };
  const initial = await run(false);
  assert.equal(initial.status, "worker_failed");
  remaining.clear();
  const inspect = () => inspectBriefWorkers(client, options, { checkpoint });
  const retry = (ids, approve = options.approve) => runCheckpointedBrief(client, { ...options, approve },
    { checkpoint, resume: true, retryWorkers: ids });
  return { ...fixture, workers, remaining, inspect, retry };
}

test("inspection returns source references without raw content and never writes", async t => {
  const { inspect, workers, checkpoint, requests } = await failedWorkers(t);
  const before = readFileSync(checkpoint, "utf8");
  const rows = await inspect();
  assert.deepEqual(rows.map(row => row.eligibility), ["retained", "eligible"]);
  assert.deepEqual(rows[1], { sessionId: workers[1].id, source: "two", status: "failed",
    eligibility: "eligible", attempt: 1, history: [] });
  assert.doesNotMatch(JSON.stringify(rows), /private|alice|why\?/);
  assert.equal(readFileSync(checkpoint, "utf8"), before);
  assert.equal(requests.length, 3);
});

test("only selected terminal workers are replaced after explicit approval", async t => {
  const { inspect, workers, retry, run, requests, checkpoint } = await failedWorkers(t);
  const old = workers[1].id;
  assert.equal((await run(true)).status, "worker_failed");
  assert.equal((await retry([old], () => false)).status, "declined");
  assert.equal(requests.length, 3);
  const phases = [];
  const result = await retry([old], event => {
    phases.push(event.phase);
    if (event.phase === "plan") {
      assert.deepEqual(event.retries.map(row => row.sessionId), [old]);
      event.retries.length = 0;
    }
    return true;
  });
  assert.deepEqual(phases, ["plan", "delivery"]);
  assert.equal(result.status, "completed");
  assert.equal(workers.length, 3);
  assert.equal(workers[2].request_id, workers[1].request_id + ":2");
  assert.deepEqual(workers[2].input, workers[1].input);
  assert.equal(result.sessions[1].sessionId, workers[0].id);
  const rows = await inspect();
  assert.deepEqual(rows[1].history, [{ sessionId: old, status: "failed" }]);
  assert.equal(rows[1].attempt, 2);
  assert.deepEqual(briefStatus(checkpoint).sessions[2].history, rows[1].history);
  assert.doesNotMatch(readFileSync(checkpoint, "utf8"), /private|alice|why\?/);
  await assert.rejects(retry([old]), /select only/);
  assert.equal((await run(true)).status, "completed");
  assert.equal(requests.length, 7);
});

test("mixed selections, stale IDs and malformed selectors reject before mutations", async t => {
  const { workers, retry, checkpoint, requests, client } = await failedWorkers(t);
  const old = workers[1].id;
  const before = readFileSync(checkpoint, "utf8");
  for (const ids of [[workers[0].id, old], [old, randomUUID()], [old, old], [], ["../"], old]) {
    await assert.rejects(retry(ids));
  }
  await assert.rejects(runCheckpointedBrief(client, options, { checkpoint, retryWorkers: [old] }), /resume/);
  assert.equal(readFileSync(checkpoint, "utf8"), before);
  assert.equal(requests.length, 3);
});

test("only failure and expiration are eligible even when the stream threw", async t => {
  for (const status of ["cancelled", "running", "hibernated", "unknown"]) {
    const { retry, inspect, workers, requests } = await failedWorkers(t, { two: status });
    assert.equal((await inspect())[1].eligibility, "resume_only");
    await assert.rejects(retry([workers[1].id]), /select only/);
    assert.equal(requests.length, 3);
  }
});

test("selection authorizes one attempt per ID and enforces a per-source ceiling", async t => {
  const { remaining, workers, inspect, retry } = await failedWorkers(t, { one: "failed", two: "expired" });
  remaining.set("two", "failed");
  assert.equal((await retry([workers[1].id])).status, "worker_failed");
  assert.equal(workers.length, 3);
  assert.equal((await retry([workers[0].id, workers[2].id])).status, "worker_failed");
  const rows = await inspect();
  assert.equal(rows[0].eligibility, "retained");
  assert.equal(rows[1].eligibility, "exhausted");
  assert.deepEqual(rows[1].history.map(item => item.status), ["expired", "failed"]);
  await assert.rejects(retry([rows[1].sessionId]), /select only/);
  assert.equal(workers.length, 5);
});

test("eligibility is checked again after the operator approves", async t => {
  const { retry, workers, requests } = await failedWorkers(t);
  const result = await retry([workers[1].id], () => {
    workers[1].status = "running";
    return true;
  });
  assert.equal(result.status, "worker_failed");
  assert.equal(requests.length, 3);
});

test("an ambiguous replacement POST resumes with its own stable identity", async t => {
  const { client, workers, retry, requests, run, inspect } = await failedWorkers(t);
  const create = client.sessions.create;
  client.sessions.create = async req => {
    await create(req);
    throw Error("lost response");
  };
  assert.equal((await retry([workers[1].id])).status, "worker_failed");
  assert.equal((await inspect())[1].eligibility, "unconfirmed");
  client.sessions.create = create;
  assert.equal((await run(true)).status, "completed");
  assert.equal(requests[3], requests[4]);
  assert.equal(workers.length, 3);
});

test("corrupt history and changed session inputs stop selective recovery", async t => {
  const { retry, workers, inspect, checkpoint } = await failedWorkers(t);
  workers[1].input.question = "substitution";
  await assert.rejects(inspect(), /changed/);
  await assert.rejects(retry([workers[1].id]), /changed/);
  const state = JSON.parse(readFileSync(checkpoint));
  state.jobs[2].history = [{ sessionId: workers[1].id, status: "failed" }];
  writeFileSync(checkpoint, JSON.stringify(state));
  await assert.rejects(inspect(), /history/);
});
