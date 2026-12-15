// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { Fabric, Session } from "@zyvor/sentra-agent";

const digest = "0123456789abcdef".repeat(4);
const request = { agent: "worker", input: false, request_id: "task-1", start_policy: "cold-only", user_id: "alice" };

test("verified creation posts the full digest and original request to a distinct route", async () => {
  const api = new Fabric({ baseUrl: "https://runtime.invalid", token: "test", fetch: async (url, init) => {
    assert.equal(url, "https://runtime.invalid/v1/sessions/verified");
    assert.equal(init.method, "POST");
    assert.equal(init.redirect, "error");
    assert.equal(init.headers.authorization, "Bearer test");
    assert.deepEqual(JSON.parse(init.body), { expected_digest_sha256: digest, request });
    return Response.json({ ...request, agent_version: digest.slice(0, 12) }, { status: 201 });
  } });
  const session = await api.sessions.createVerified(request, digest);
  assert.ok(session instanceof Session);
  assert.equal(session.request_id, request.request_id);
});

test("old runtimes, conflicts and stale deployments never trigger a second create", async () => {
  for (const status of [404, 405, 409, 412]) {
    const requests = [];
    const api = new Fabric({ fetch: async url => {
      requests.push(url);
      return Response.json({ error: "unavailable" }, { status });
    } });
    await assert.rejects(api.sessions.createVerified(request, digest), err => err.status === status);
    assert.deepEqual(requests, ["http://127.0.0.1:9096/v1/sessions/verified"]);
  }
});

test("verified creation rejects an abbreviated digest or the wrong response", async () => {
  const api = new Fabric({ fetch: () => assert.fail("unexpected request") });
  for (const bad of [digest.slice(0, 12), digest.toUpperCase(), null, 12, "g".repeat(64)]) {
    await assert.rejects(api.sessions.createVerified(request, bad), /SHA-256/);
  }
  for (const value of [{ agent: "worker", agent_version: "other" },
    { agent: "other", agent_version: digest.slice(0, 12) }]) {
    api.fetch = async () => Response.json(value);
    await assert.rejects(api.sessions.createVerified(request, digest), /unexpected verified/);
  }
});
