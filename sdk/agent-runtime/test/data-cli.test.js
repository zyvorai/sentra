import assert from "node:assert/strict";
import test from "node:test";
import { dataCommand, parseDataArgs } from "../src/data-cli.js";

function io(body) {
  const out = [], urls = [];
  return {
    out, urls, env: {}, log: l => out.push(l), error: l => out.push(l),
    fetch: async url => { urls.push(url); return new Response(JSON.stringify(body), { status: 200 }); },
  };
}

test("data policy shows path and content rules, escaped", async () => {
  const t = io({ configured: true, error: null, decisions: [],
    rules: [{ id: "hr", label: "restricted", paths: ["/w/hr"], deny: ["write"] }],
    content: [{ id: "m\u001b[2J", label: "confidential", markers: ["nightjar"], detectors: [], deny: [] }] });
  assert.equal(await dataCommand(["policy"], t), 0);
  assert.match(t.out[0], /"hr" {2}"restricted" {2}denies "write"/);
  assert.match(t.out[0], /records only/);
  assert.ok(!t.out[0].includes("\u001b"));
});

test("data access passes the filters and lists decisions", async () => {
  const t = io({ configured: true, error: null, rules: [], content: [], decisions: [
    { at: "2026-01-01T00:00:00Z", phase: "denied", session_id: "s1",
      detail: { access: "egress", stage: "request", agent: "a", rules: ["mark"] } }] });
  assert.equal(await dataCommand(["access", "--session", "s1", "--limit", "5"], t), 0);
  assert.match(t.urls[0], /\/v1\/data-policy\?session_id=s1&limit=5$/);
  assert.match(t.out[0], /denied .*"egress" {2}"request" {2}"a" {2}"s1" {2}"mark"/);
});

test("data exits 1 for an unreadable policy and for bad arguments", async () => {
  const broken = io({ configured: true, error: "the data policy is not valid", rules: [], content: [], decisions: [] });
  assert.equal(await dataCommand(["policy"], broken), 1);
  assert.throws(() => parseDataArgs(["policy", "--limit", "1"]));
  assert.throws(() => parseDataArgs(["access", "--limit", "x"]));
  assert.equal(await dataCommand(["nope"], io({})), 1);
});
