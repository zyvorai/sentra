// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { preflightMission, MissionReadinessError, runMission } from "@zyvor/sentra-agent/workflow";

const fixed = JSON.parse(readFileSync(new URL("../examples/mission-fixed.json", import.meta.url)));
const config = { ...fixed, readiness: { requireModel: true }, tasks: fixed.tasks.slice(0, 1) };
const dynamic = JSON.parse(readFileSync(new URL("../examples/mission.json", import.meta.url)));
const sha = "a".repeat(64);

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "preflight-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const checkpoint = join(dir, "run");
  const reads = [], calls = [], sessions = new Map();
  const manifest = { model_socket: { base_url: "https://private.invalid", credential: "private-key" },
    max_concurrent_sessions: 1, credentials: ["private-key"] };
  const client = { baseUrl: "http://localhost:9096", agents: {
    async get(name) {
      reads.push(name);
      return { name, version: sha.slice(0, 12), digest_sha256: sha, manifest };
    },
    async warmPool(agent) {
      reads.push(agent + "/warm-pool");
      return { agent, agent_version: sha.slice(0, 12), ready: 1, desired: 2, claiming: 0,
        reconciling: 1, sandboxes: [{ id: "private-vm" }] };
    },
  }, sessions: {
    async get(id) { return sessions.get(id); },
    async create(req) {
      calls.push(req);
      const session = { ...req, id: randomUUID(), agent_version: sha.slice(0, 12),
        start_mode: req.start_policy === "cold-only" ? "cold" : "warm",
        async result() {
          if (req.agent === dynamic.planner) return { tasks: config.tasks };
          return req.agent === config.reviewer ? { passed: true } : "private answer";
        } };
      sessions.set(session.id, session);
      return session;
    },
  } };
  const run = (source = config, options = {}) => runMission(client, source, {
    checkpoint, approve: () => true, ...options,
  });
  return { run, checkpoint, manifest, reads, calls, client };
}

test("fixed preflight omits idle workers and never discloses manifest or VM details", async t => {
  const { client, reads, calls } = fixture(t);
  const workers = [...config.workers, { agent: "idle", capabilities: ["other"] }];
  const report = await preflightMission(client, { ...config, workers });
  assert.equal(report.ready, true);
  assert.equal(report.maximumSessions, 4);
  assert.deepEqual(report.deployments.map(d => d.demand), [1, 1]);
  assert.equal(reads.length, 4);
  assert.ok(!reads.includes("idle"));
  assert.equal(calls.length, 0);
  assert.doesNotMatch(JSON.stringify(report), /private|migration|credentials|sandboxes/);
});

test("dynamic preflight includes planner, candidates and reviewer with capacity warnings", async t => {
  const { client, calls } = fixture(t);
  const report = await preflightMission(client, dynamic);
  assert.deepEqual(report.deployments.map(d => d.role), ["planner", "worker", "reviewer"]);
  assert.deepEqual(report.deployments[1].warnings, ["capacity_below_demand", "warm_below_demand"]);
  assert.equal(report.ready, true);
  assert.equal(calls.length, 0);
});

test("guard rejects missing model and per-user home before planner or checkpoint", async t => {
  const { manifest, run, checkpoint, calls } = fixture(t);
  delete manifest.model_socket;
  manifest.home_volume = { per_user: true };
  await assert.rejects(run({ ...dynamic, readiness: { requireModel: true } }), error => {
    assert.ok(error instanceof MissionReadinessError);
    assert.deepEqual(error.report.deployments[0].errors, ["model_missing", "user_required"]);
    return true;
  });
  assert.equal(calls.length, 0);
  assert.equal(existsSync(checkpoint), false);
  assert.equal(existsSync(checkpoint + ".lock"), false);
});

test("returns safe per-deployment errors and distinguishes optional warm capacity", async t => {
  const { client } = fixture(t);
  const get = client.agents.get;
  client.agents.get = async name => {
    if (name === config.reviewer) throw Object.assign(Error("private"), { status: 404 });
    return get(name);
  };
  client.agents.warmPool = async () => { throw Object.assign(Error("private"), { status: 403 }); };
  const report = await preflightMission(client, config);
  assert.deepEqual(report.deployments[0].warnings, ["pool_access_denied"]);
  assert.deepEqual(report.deployments[1].errors, ["not_found"]);
  assert.doesNotMatch(JSON.stringify(report), /private/);
  const strict = await preflightMission(client, { ...config, readiness: { startPolicy: "require-warm" } });
  assert.deepEqual(strict.deployments[0].errors, ["pool_access_denied"]);
});

test("empty and stale warm pools cannot clear a strict check", async t => {
  const { client } = fixture(t);
  const pool = client.agents.warmPool;
  const strict = { ...config, readiness: { startPolicy: "require-warm" } };
  client.agents.warmPool = async agent => ({ ...await pool(agent), ready: 0 });
  assert.equal((await preflightMission(client, strict)).ready, false);
  assert.equal((await preflightMission(client, config)).ready, true);
  client.agents.warmPool = async agent => ({ ...await pool(agent), agent_version: "different" });
  assert.equal((await preflightMission(client, config)).ready, false);
});

test("cold-only skips pools and passes policy through planner, worker and review", async t => {
  const { run, reads, calls, checkpoint } = fixture(t);
  const source = { ...dynamic, readiness: { startPolicy: "cold-only" } };
  const output = await run(source, { approve(decision) {
    if (decision.plan) assert.equal(decision.plan.readiness.startPolicy, "cold-only");
    return true;
  } });
  assert.equal(output.status, "completed");
  assert.equal(calls.length, 3);
  assert.ok(calls.every(c => c.start_policy === "cold-only"));
  assert.ok(!reads.some(name => name.endsWith("/warm-pool")));
  assert.doesNotMatch(readFileSync(checkpoint, "utf8"), /private/);
  await run(source, { resume: true });
  assert.equal(calls.length, 3);
});

test("pin validation and runtime user syntax fail before remote reads", async t => {
  const { client, reads } = fixture(t);
  for (const readiness of [{ digests: {} }, { requireModel: "yes" }, { startPolicy: "fast" }, { extra: 2 }]) {
    await assert.rejects(preflightMission(client, { ...config, readiness }));
  }
  await assert.rejects(preflightMission(client, { ...config, user_id: "a..b" }));
  await assert.rejects(preflightMission(client, config, { signal: AbortSignal.abort() }));
  assert.equal(reads.length, 0);
  const digests = { "mission-worker": sha, "mission-reviewer": "f".repeat(64) };
  const report = await preflightMission(client, { ...config, readiness: { digests } });
  assert.deepEqual(report.deployments[1].errors, ["digest_mismatch"]);
});

test("redeployment during approval prevents the first POST", async t => {
  const { run, calls, client } = fixture(t);
  await assert.rejects(run(config, { approve() {
    const get = client.agents.get;
    client.agents.get = async name => ({ ...await get(name), version: "b".repeat(12), digest_sha256: "b".repeat(64) });
    return true;
  } }), /changed before dispatch/);
  assert.equal(calls.length, 0);
});

test("changed version on resume cannot start new work", async t => {
  const { run, client, calls } = fixture(t);
  await run(config, { approve: () => false });
  const get = client.agents.get;
  client.agents.get = async name => ({ ...await get(name), version: "b".repeat(12), digest_sha256: "b".repeat(64) });
  const pool = client.agents.warmPool;
  client.agents.warmPool = async agent => ({ ...await pool(agent), agent_version: "b".repeat(12) });
  await assert.rejects(run(config, { resume: true }), /changed on resume/);
  assert.equal(calls.length, 0);
});

test("rejects a returned session with the wrong version, mode or policy before reading its result", async t => {
  for (const mismatch of [{ agent_version: "other" }, { start_mode: "cold" }, { start_policy: "prefer-warm" }]) {
    const { run, client, calls } = fixture(t);
    const create = client.sessions.create;
    client.sessions.create = async req => ({ ...await create(req), ...mismatch, result: () => assert.fail() });
    await assert.rejects(run({ ...config, readiness: { startPolicy: "require-warm" } }), /unexpected mission session/);
    assert.equal(calls.length, 1);
  }
});

test("default mission requires no deployment reads and preserves original request shape", async t => {
  const { run, client, calls } = fixture(t);
  delete client.agents;
  await run(fixed);
  assert.ok(calls.every(c => !Object.hasOwn(c, "start_policy")));
});

test("CLI preflight reads only agent metadata and returns code four for blocked deployments", async t => {
  const { client, checkpoint } = fixture(t);
  const requests = [];
  let missing = false;
  const server = createServer(async (req, res) => {
    requests.push([req.method, req.url]);
    const agent = req.url.split("/")[3];
    if (missing) res.writeHead(404);
    res.end(JSON.stringify(missing ? { error: "private" } : req.url.endsWith("/warm-pool")
      ? await client.agents.warmPool(agent) : await client.agents.get(agent)));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  writeFileSync(checkpoint, JSON.stringify(config));
  const cli = fileURLToPath(new URL("../examples/mission.mjs", import.meta.url));
  const invoke = () => promisify(execFile)(process.execPath, [cli, "preflight", checkpoint], {
    env: { ...process.env, FABRIC_AGENT_URL: "http://127.0.0.1:" + server.address().port, FABRIC_AGENT_TOKEN: "mock" },
  });
  assert.equal(JSON.parse((await invoke()).stdout).ready, true);
  missing = true;
  await assert.rejects(invoke(), e => e.code === 4 && JSON.parse(e.stdout).ready === false);
  assert.equal(requests.length, 6);
  assert.ok(requests.every(([method, url]) => method === "GET" && url.startsWith("/v1/agents/")));
});

test("verified starts bind planner, workers and reviewers and reconnect without new POSTs", async t => {
  const { client, run, calls, reads } = fixture(t);
  const create = client.sessions.create;
  client.sessions.create = () => assert.fail("unchecked creation");
  client.sessions.createVerified = (req, digest) => {
    assert.equal(digest, sha);
    return create(req);
  };
  const source = { ...dynamic, readiness: { verifiedStart: true } };
  const result = await run(source, { approve(decision) {
    if (decision.plan) assert.equal(decision.plan.readiness.verifiedStart, true);
    return true;
  } });
  assert.equal(result.status, "completed");
  assert.equal(reads.length, 6);
  assert.deepEqual(calls.map(req => req.agent), ["mission-planner", "mission-worker", "mission-reviewer"]);
  await run(source, { resume: true });
  assert.equal(calls.length, 3);
});

test("verified starts require client support and cannot silently downgrade", async t => {
  const { client, run, calls, checkpoint } = fixture(t);
  await assert.rejects(run({ ...config, readiness: { verifiedStart: "true" } }), /readiness policy/);
  const source = { ...config, readiness: { verifiedStart: true } };
  await assert.rejects(run(source), /verified session client/);
  assert.equal(existsSync(checkpoint), false);
  client.sessions.createVerified = async () => { throw Object.assign(Error("changed"), { status: 412 }); };
  await assert.rejects(run(source), error => error.status === 412);
  assert.equal(calls.length, 0);
  await assert.rejects(run(config, { resume: true }), /mismatch/);
});
