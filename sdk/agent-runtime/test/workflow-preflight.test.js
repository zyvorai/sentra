// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { preflightWorkflow, validateWorkflow } from "@zyvor/sentra-agent/workflow";

const hash = "a".repeat(64);
const record = (name, manifest = {}) => ({ name, manifest, digest_sha256: hash, version: hash.slice(0, 12) });
const step = (id, agent, needs = []) => ({ id, agent, needs, input: "private-input" });
const inspect = (get, steps, options = {}) => preflightWorkflow({ agents: { get } }, { steps, ...options });

test("preflight limits lookups and retains plan order and a complete digest map", async () => {
  const names = ["__proto__", "reader", "writer", "editor", "tester", "constructor"];
  const steps = names.map(name => step(name, name));
  steps.push(step("second", "reader"), step("third", "reader"));
  let calls = 0, active = 0, peak = 0;
  const result = await inspect(async name => {
    calls++;
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setTimeout(resolve, name === "reader" ? 10 : 1));
    active--;
    return record(name, { max_concurrent_sessions: 1, secret: "private-data" });
  }, steps, { agentLimits: { reader: 2 } });
  assert.equal(calls, names.length);
  assert.equal(peak, 4);
  assert.equal(result.ready, true);
  assert.equal(result.pinned, false);
  assert.deepEqual(result.deployments.map(item => item.agent), names);
  assert.equal(result.deployments[1].upperBound, 2);
  assert.deepEqual(result.deployments[1].warnings, ["capacity_below_bound"]);
  assert.deepEqual(result.digests, Object.fromEntries(names.map(name => [name, hash])));
  assert.doesNotMatch(JSON.stringify(result), /private/);
  validateWorkflow({ steps, digests: result.digests });
});

test("propagate deployment drift through a diamond and isolate missing user IDs", async () => {
  const steps = [step("end", "ok", ["left", "right", "home"]),
    step("left", "ok", ["root"]), step("right", "ok", ["root"]), step("root", "old"),
    step("home", "storage"), { ...step("other", "storage"), user_id: "secret" }];
  const report = await inspect(name => record(name, { home_volume: { per_user: name === "storage" } }),
    steps, { digests: { old: hash.slice(0, 63) + "b", ok: hash, storage: hash } });
  assert.equal(report.pinned, true);
  assert.equal(report.ready, false);
  assert.equal(report.digests, undefined);
  assert.deepEqual(report.blocked, [
    { step: "end", causes: ["root", "home"] }, { step: "left", causes: ["root"] },
    { step: "right", causes: ["root"] }, { step: "root", causes: ["root"] },
    { step: "home", causes: ["home"] },
  ]);
  assert.doesNotMatch(JSON.stringify(report), /secret/);
});

test("report all lookup failures without exposing server details", async () => {
  const report = await inspect(name => {
    if (name === "wrong") return record("different");
    if (name === "bad") return record(name, { max_concurrent_sessions: 0 });
    throw Object.assign(new Error("private"), { status: Number(name) });
  }, ["403", "404", "500", "wrong", "bad"].map(name => step(name, name)));
  assert.deepEqual(report.deployments.flatMap(row => row.errors),
    ["access_denied", "not_found", "unavailable", "invalid_deployment", "invalid_capacity"]);
  assert.doesNotMatch(JSON.stringify(report), /private/);
});

test("invalid pins and cancellation prevent inventory reads", async () => {
  let calls = 0;
  const client = { agents: { get() { calls++; } } };
  const steps = [step("one", "reader")];
  for (const digests of [{}, null, { reader: hash, extra: hash }, { reader: hash.toUpperCase() }]) {
    await assert.rejects(preflightWorkflow(client, { steps, digests }), TypeError);
  }
  await assert.rejects(preflightWorkflow(client, { steps }, { signal: AbortSignal.abort() }), /abort/i);
  assert.equal(calls, 0);
});
