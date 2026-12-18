// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { runWorkflow, validateWorkflow, workflowStatus } from "@zyvor/sentra-agent/workflow";

const step = (id, agent = id, extra = {}) => ({ id, agent, ...extra });
const single = { steps: [step("first")] };

function fixture(t, generate = async () => "ok") {
  const dir = mkdtempSync(join(tmpdir(), "sentra-flow-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const checkpoint = join(dir, "state.json");
  const calls = [], saved = new Map();
  const sessions = {
    async create(request) {
      calls.push(request);
      const id = String(saved.size);
      const session = {
        ...request, id,
        async *events({ signal }) {
          const value = await generate(request, signal);
          yield value?.kind ? value : { kind: "session.result", data: value };
        },
      };
      saved.set(id, session);
      return session;
    },
    async get(id) { return saved.get(id); },
  };
  const client = { baseUrl: "http://localhost", sessions };
  const run = (plan = single, options) => runWorkflow(client, plan, { checkpoint, ...options });
  return { calls, saved, run, client, checkpoint };
}

test("validates every branch before side effects and gives a dependency preview", async t => {
  const { run, calls } = fixture(t);
  const root = step("a");
  const leaf = step("b", "worker", { needs: ["a"] });
  assert.deepEqual(validateWorkflow({ steps: [leaf, root] }).layers, [["a"], ["b"]]);
  for (const bad of [
    { steps: [] }, { steps: [root, root] }, { steps: [leaf] },
    { steps: [leaf, { ...root, needs: ["b"] }] },
    { steps: [root, { ...leaf, collect: ["c"] }] },
    { steps: [root, { ...leaf, needs: ["a", "a"] }] },
    { ...single, concurrency: 0 }, { ...single, agentLimits: { first: 100 } },
    { ...single, agentLimits: { typo: 1 } }, { ...single, concurency: 3 },
    ...[{ request_id: "custom" }, { start_policy: "warm" }, { priority: 1.1 },
      { ttl_seconds: 0 }, { input: () => null }, { input: NaN }].map(extra => ({ steps: [{ ...root, ...extra }] })),
  ]) await assert.rejects(run(bad), TypeError);
  assert.equal(calls.length, 0);
});

test("ready dependents overtake unrelated slow work within both limits", async t => {
  let active = 0, peak = 0, release;
  const barrier = new Promise(resolve => { release = resolve; });
  const { run, calls } = fixture(t, async request => {
    peak = Math.max(peak, ++active);
    if (request.agent === "slow") await barrier;
    if (request.agent === "writer") release();
    await setImmediate();
    active--;
    return request.agent;
  });
  const { jobs } = await run({
    concurrency: 2, agentLimits: { worker: 1 },
    steps: [
      step("low", "worker", { priority: -1 }),
      step("high", "worker", { priority: 10 }),
      step("other", "slow", { priority: -2 }),
      step("write", "writer", { needs: ["high"], priority: 1 }),
    ],
  });
  assert.deepEqual(calls.map(item => item.agent), ["worker", "slow", "writer", "worker"]);
  assert.equal(peak, 2);
  assert.deepEqual(jobs.map(job => job.id), ["low", "high", "other", "write"]);
});

test("dependencies control ordering without implicit data sharing", async t => {
  const { run, calls, checkpoint } = fixture(t, async ({ input }) => input);
  await run({ steps: [
    step("a", "one", { input: false }), step("b", "two", { input: "private-value" }),
    step("c", "three", { needs: ["a", "b"], collect: ["a"], input: 0 }),
    step("d", "four", { needs: ["b"], input: "constant" }),
  ] });
  assert.deepEqual(calls[2].input, { input: 0, results: { a: false } });
  assert.equal(calls[3].input, "constant");
  assert.doesNotMatch(JSON.stringify(workflowStatus(checkpoint)), /private-value/);
  if (process.platform !== "win32") assert.equal(statSync(checkpoint).mode & 0o777, 0o600);
});

for (const status of ["failed", "expired", "cancelled"]) {
  test(status + " is final and skips descendants without blocking other branches", async t => {
    const { run, calls } = fixture(t, async ({ agent }) => agent === "a" ? { kind: "session." + status } : 1);
    const plan = { steps: [step("c", "c", { needs: ["b"] }), step("b", "b", { needs: ["a"] }),
      step("a"), step("d")] };
    const result = await run(plan);
    assert.deepEqual(result.jobs.map(job => job.status), ["skipped", "skipped", status, "completed"]);
    assert.deepEqual(result.jobs[0].blockedBy, ["b"]);
    assert.deepEqual(await run(plan, { resume: true }), result);
    assert.equal(calls.length, 2);
  });
}

test("checkpoint identity prevents replacement or resume against a different endpoint or plan", async t => {
  const { run, calls, client, checkpoint } = fixture(t);
  await run();
  const before = readFileSync(checkpoint);
  await assert.rejects(run(), /exists/);
  await assert.rejects(run({ steps: [step("a")] }, { resume: true }), /does not match/);
  client.baseUrl = "https://other";
  await assert.rejects(run(single, { resume: true }), /does not match/);
  assert.deepEqual(readFileSync(checkpoint), before);
  writeFileSync(checkpoint, "{}");
  await assert.rejects(run(single, { resume: true }), /unsupported/);
  assert.equal(calls.length, 1);
});

test("lock excludes a second runner and abort detaches without creating another session", async t => {
  const controller = new AbortController();
  const { run, saved, checkpoint, calls } = fixture(t, async (_, signal) => {
    await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    signal.throwIfAborted();
  });
  const first = run(single, { signal: controller.signal });
  await setImmediate();
  await assert.rejects(run(single, { resume: true }), /EEXIST/);
  controller.abort();
  await assert.rejects(first, /abort/i);
  assert.equal(workflowStatus(checkpoint).jobs[0].status, "running");
  saved.get("0").events = async function* () { yield { kind: "session.result", data: false }; };
  assert.equal((await run(single, { resume: true })).jobs[0].value, false);
  assert.equal(calls.length, 1);
});

test("unexpected stream closure cannot release a dependent with an empty result", async t => {
  const { run, client, calls } = fixture(t);
  const create = client.sessions.create;
  client.sessions.create = async request => ({ ...await create(request), events: async function* () {} });
  await assert.rejects(run({ steps: [step("a"), step("b", "b", { needs: ["a"] })] }), /missing terminal/);
  assert.equal(calls.length, 1);
});

test("pre-aborted runs leave the checkpoint path available", async t => {
  const { run, calls } = fixture(t);
  await assert.rejects(run(single, { signal: AbortSignal.abort() }), /abort/i);
  assert.equal(calls.length, 0);
  assert.equal((await run()).jobs[0].status, "completed");
});

test("a wrong session identity cannot release dependent steps", async t => {
  const { run, client, calls } = fixture(t);
  const create = client.sessions.create;
  client.sessions.create = async request => ({ ...await create(request), request_id: "wrong" });
  await assert.rejects(run({ steps: [step("a"), step("b", "b", { needs: ["a"] })] }), /identity/);
  assert.equal(calls.length, 1);
});

test("verified admission retries lost responses with stable identity and binds pins to resume", async t => {
  const { client, run } = fixture(t);
  const digests = { first: "a".repeat(64), next: "b".repeat(64) };
  const steps = [step("first"), step("next", "next", { needs: ["first"], collect: ["first"] })];
  const requests = [];
  const create = client.sessions.create;
  client.sessions.create = () => assert.fail("unexpected unverified start");
  client.sessions.createVerified = async (request, pin) => {
    requests.push([request, pin]);
    if (requests.length === 1) throw new Error("response lost");
    return { ...await create(request), agent_version: pin.slice(0, 12) };
  };
  await assert.rejects(run({ steps, digests }), /response lost/);
  for (const changed of [{ steps }, { steps, digests: { ...digests, first: "c".repeat(64) } }]) {
    await assert.rejects(run(changed, { resume: true }), /checkpoint does not match/);
  }
  const result = await run({ steps, digests: { next: digests.next, first: digests.first } }, { resume: true });
  assert.deepEqual(requests[0], requests[1]);
  assert.deepEqual(requests.map(pair => pair[1]), [digests.first, digests.first, digests.next]);
  assert.deepEqual(requests[2][0].input.results, { first: "ok" });
  assert.equal(result.jobs[1].status, "completed");
});

test("wrong version on reconnect keeps downstream tasks queued", async t => {
  const { client, run, calls, checkpoint } = fixture(t, async () => { throw new Error("detached"); });
  const plan = { steps: [step("a"), step("b", "a", { needs: ["a"] })], digests: { a: "a".repeat(64) } };
  client.sessions.createVerified = async request =>
    ({ ...await client.sessions.create(request), agent_version: "a".repeat(12) });
  await assert.rejects(run(plan), /detached/);
  const get = client.sessions.get;
  client.sessions.get = async id => ({ ...await get(id), agent_version: "b".repeat(12) });
  await assert.rejects(run(plan, { resume: true }), /unexpected deployment/);
  assert.equal(calls.length, 1);
  assert.deepEqual(workflowStatus(checkpoint).jobs.map(job => job.status), ["running", "queued"]);
});

test("policy blocks indirect transfers and missing owners before checkpoint creation", async t => {
  const { run, calls, checkpoint } = fixture(t);
  const plan = { steps: [
    step("a", "reader", { user_id: "alice", input: "secret" }),
    step("b", "editor", { user_id: "alice", needs: ["a"], collect: ["a"] }),
    step("c", "writer", { user_id: "bob", needs: ["b"], collect: ["b"] }),
    step("d", "writer", { needs: ["c"], collect: ["c"] }),
  ] };
  const policy = { requireSameUser: true, allowTransfers: [["reader", "editor"], ["editor", "writer"]] };
  await assert.rejects(run(plan, { policy }), error => {
    assert.equal(error.name, "WorkflowPolicyError");
    const { violations } = error.report;
    assert.ok(violations.some(v => v.kind === "transfer" && v.source === "a" && v.target === "c"));
    assert.ok(violations.some(v => v.kind === "user_boundary" && v.source === "c" && v.target === "d"));
    assert.ok(violations.some(v => v.kind === "user_boundary" && v.source === "a" && v.target === "c"));
    assert.doesNotMatch(JSON.stringify(error.report), /alice|bob|secret/);
    return true;
  });
  assert.equal(calls.length, 0);
  assert.throws(() => statSync(checkpoint), { code: "ENOENT" });
});

test("policy limits actual dispatch without modifying caller plan or requiring users for ordering", async t => {
  let busy = 0, peak = 0;
  const { run, checkpoint } = fixture(t, async () => {
    peak = Math.max(++busy, peak);
    await setImmediate();
    busy--;
    return "done";
  });
  const plan = { concurrency: 5, steps: [
    step("a"), step("b"), step("c"), step("d"), step("e", "other", { needs: ["a"] }),
  ] };
  const policy = { maxActive: 2, requireSameUser: true };
  const promise = run(plan, { policy });
  policy.maxActive = 5;
  const result = await promise;
  assert.equal(peak, 2);
  assert.equal(plan.concurrency, 5);
  assert.equal(result.jobs.length, 5);
  assert.match(workflowStatus(checkpoint).policyHash, /^[a-f0-9]{64}$/);
});

test("resume requires the original effective policy even after a lost response", async t => {
  const { run, client, calls, checkpoint } = fixture(t);
  const create = client.sessions.create;
  client.sessions.create = async () => { throw new Error("offline"); };
  const plan = { steps: [step("a"), step("b")] };
  const policy = { maxActive: 1, allowTransfers: [["a", "b"], ["b", "a"]] };
  await assert.rejects(run(plan, { policy }), /offline/);
  const before = readFileSync(checkpoint);
  client.sessions.create = create;
  for (const changed of [undefined, {}, { ...policy, maxActive: 2 }, { ...policy, allowTransfers: [] }]) {
    await assert.rejects(run(plan, { resume: true, policy: changed }), /policy mismatch/);
  }
  assert.deepEqual(readFileSync(checkpoint), before);
  assert.equal(calls.length, 0);
  await run(plan, { resume: true, policy: {
    allowTransfers: [...policy.allowTransfers].reverse(), maxActive: 1, durations: { a: 1 },
  } });
  assert.equal(calls.length, 2);
});

test("a session owner mismatch prevents collecting results on reconnect", async t => {
  const { run, client, calls, checkpoint } = fixture(t, async () => { throw new Error("offline"); });
  const plan = { steps: [step("a", "one", { user_id: "alice" }),
    step("b", "one", { user_id: "alice", needs: ["a"], collect: ["a"] })] };
  const policy = { requireSameUser: true };
  await assert.rejects(run(plan, { policy }), /offline/);
  const get = client.sessions.get;
  client.sessions.get = async id => ({ ...await get(id), user_id: "bob" });
  await assert.rejects(run(plan, { policy, resume: true }), /unexpected session user/);
  assert.equal(calls.length, 1);
  assert.equal(workflowStatus(checkpoint).jobs[1].status, "queued");
});
