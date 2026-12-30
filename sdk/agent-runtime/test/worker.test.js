// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import net from "node:net";
import http from "node:http";

const here = fileURLToPath(new URL(".", import.meta.url));
const workerPath = resolve(here, "../../../agent-runtime/src/worker.mjs");

async function freePort() {
  const server = net.createServer();
  await new Promise((resolveReady, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolveReady);
  });
  const port = server.address().port;
  await new Promise((resolveClose) => server.close(resolveClose));
  return port;
}

async function poll(url, predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) {
        last = await response.json();
        if (predicate(last)) return last;
      }
    } catch {}
    await new Promise((resolveWait) => setTimeout(resolveWait, 25));
  }
  throw new Error(`poll timeout; last=${JSON.stringify(last)}`);
}

test("worker exposes waiting state only while blocked in nextSteer", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "zyvor-agent-worker-"));
  const bundle = join(dir, "bundle.mjs");
  await writeFile(bundle, `export default async (ctx) => {\n  const value = await ctx.nextSteer({ timeoutMs: 5000 });\n  return { value };\n};\n`);
  const port = await freePort();
  const child = spawn(process.execPath, [workerPath], {
    env: {
      ...process.env,
      ZYVOR_SESSION_ID: "test-session",
      ZYVOR_EGRESS_CAPABILITY: "test-capability",
      ZYVOR_EGRESS_BROKER: "http://127.0.0.1:9",
      ZYVOR_AGENT_PORT: String(port),
      ZYVOR_AGENT_BUNDLE: bundle,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(async () => {
    child.kill("SIGTERM");
    await rm(dir, { recursive: true, force: true });
  });

  await poll(`http://127.0.0.1:${port}/health`, (v) => v.ok === true);
  const run = await fetch(`http://127.0.0.1:${port}/run`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ input: { prompt: "hello" } }),
  });
  assert.equal(run.status, 202);

  const waiting = await poll(`http://127.0.0.1:${port}/status`, (v) => v.status === "waiting");
  assert.equal(waiting.status, "waiting");

  const steer = await fetch(`http://127.0.0.1:${port}/steer`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: { focus: "KVM" } }),
  });
  assert.equal(steer.status, 202);

  await poll(`http://127.0.0.1:${port}/status`, (v) => v.status === "completed");
  const events = await (await fetch(`http://127.0.0.1:${port}/events?after=0`)).json();
  const kinds = events.items.map((e) => e.kind);
  assert.ok(kinds.includes("session.waiting"));
  assert.ok(kinds.includes("session.running"));
  assert.ok(kinds.includes("session.result"));
});

test("worker gives the agent its memory as frozen data, keeps it out of the events, and lets it propose", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "zyvor-agent-worker-"));
  const bundle = join(dir, "bundle.mjs");
  await writeFile(bundle, `export default async (ctx) => {
  let frozen = false;
  try { ctx.memory.items[0].text = "changed"; } catch { frozen = true; }
  ctx.memory.propose("likes window seats", "preference");
  return { items: ctx.memory.items.map((i) => i.text), tainted: ctx.memory.items.map((i) => i.tainted), frozen: frozen || ctx.memory.items[0].text !== "changed" };
};\n`);
  const port = await freePort();
  const child = spawn(process.execPath, [workerPath], {
    env: { ...process.env, ZYVOR_SESSION_ID: "s", ZYVOR_EGRESS_CAPABILITY: "c", ZYVOR_EGRESS_BROKER: "http://127.0.0.1:9", ZYVOR_AGENT_PORT: String(port), ZYVOR_AGENT_BUNDLE: bundle },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(async () => { child.kill("SIGTERM"); await rm(dir, { recursive: true, force: true }); });
  await poll(`http://127.0.0.1:${port}/health`, (v) => v.ok === true);
  const run = await fetch(`http://127.0.0.1:${port}/run`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ input: { message: "hi" }, memory: [{ text: "vegetarian", kind: "fact", pinned: true, tainted: false }, { text: "from a web page", kind: "note", pinned: false, tainted: true }] }),
  });
  assert.equal(run.status, 202);
  const events = await poll(`http://127.0.0.1:${port}/events?after=0`, (v) => v.items.some((e) => e.kind === "session.result"));
  const result = events.items.find((e) => e.kind === "session.result").data;
  assert.deepEqual(result.items, ["vegetarian", "from a web page"]);
  assert.deepEqual(result.tainted, [false, true]);
  assert.equal(result.frozen, true, "an agent cannot edit the entries it was given");
  const proposal = events.items.find((e) => e.kind === "memory.propose");
  assert.deepEqual(proposal.data, { text: "likes window seats", kind: "preference" });
  assert.equal(JSON.stringify(events.items.filter((e) => e.kind !== "memory.propose" && e.kind !== "session.result")).includes("vegetarian"), false, "memory is not echoed into the session events");
});

test("worker without memory in the run request gives an empty list", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "zyvor-agent-worker-"));
  const bundle = join(dir, "bundle.mjs");
  await writeFile(bundle, "export default async (ctx) => ({ n: ctx.memory.items.length });\n");
  const port = await freePort();
  const child = spawn(process.execPath, [workerPath], {
    env: { ...process.env, ZYVOR_SESSION_ID: "s", ZYVOR_EGRESS_CAPABILITY: "c", ZYVOR_EGRESS_BROKER: "http://127.0.0.1:9", ZYVOR_AGENT_PORT: String(port), ZYVOR_AGENT_BUNDLE: bundle },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(async () => { child.kill("SIGTERM"); await rm(dir, { recursive: true, force: true }); });
  await poll(`http://127.0.0.1:${port}/health`, (v) => v.ok === true);
  await fetch(`http://127.0.0.1:${port}/run`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ input: {} }) });
  const events = await poll(`http://127.0.0.1:${port}/events?after=0`, (v) => v.items.some((e) => e.kind === "session.result"));
  assert.deepEqual(events.items.find((e) => e.kind === "session.result").data, { n: 0 });
});

test("worker /rekey gives a forked cell its own identity on every later broker call", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "zyvor-agent-worker-"));
  const bundle = join(dir, "bundle.mjs");
  await writeFile(bundle, `export default async (ctx) => { try { await ctx.fetch("http://example.invalid/"); } catch {} return { id: ctx.sessionId }; };\n`);
  const seen = [];
  const { createServer } = await import("node:http");
  const brokerServer = createServer((req, res) => {
    seen.push({ session: req.headers["x-zyvor-session-id"], capability: req.headers["x-zyvor-egress-capability"] });
    res.writeHead(502, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "stub" }));
  });
  await new Promise((r) => brokerServer.listen(0, "127.0.0.1", r));
  const brokerUrl = `http://127.0.0.1:${brokerServer.address().port}`;
  const port = await freePort();
  const child = spawn(process.execPath, [workerPath], {
    env: { ...process.env, ZYVOR_SESSION_ID: "parent", ZYVOR_EGRESS_CAPABILITY: "parent-cap", ZYVOR_EGRESS_BROKER: brokerUrl, ZYVOR_AGENT_PORT: String(port), ZYVOR_AGENT_BUNDLE: bundle },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(async () => { child.kill("SIGTERM"); brokerServer.close(); await rm(dir, { recursive: true, force: true }); });
  await poll(`http://127.0.0.1:${port}/health`, (v) => v.ok === true);
  const post = (path, body) => fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  assert.equal((await post("/rekey", { session_id: "child" })).status, 400, "an incomplete identity is refused");
  assert.equal((await post("/rekey", { session_id: "child", capability: "child-cap", broker: brokerUrl })).status, 200);
  await post("/run", { input: {} });
  await poll(`http://127.0.0.1:${port}/status`, (v) => v.status === "completed");
  assert.deepEqual(seen, [{ session: "child", capability: "child-cap" }]);
});

test("worker gives the agent its project context: rules as rules, notes quoted as data, and lets it propose and look up", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "zyvor-agent-worker-"));
  const bundle = join(dir, "bundle.mjs");
  await writeFile(bundle, `export default async (ctx) => {
  await ctx.model.chat([{ role: "user", content: "go" }]);
  ctx.project.propose("Use cents.", { key: "money" });
  const found = await ctx.project.lookup("money");
  const missing = await ctx.project.lookup("../x");
  return { rules: ctx.project.rules, frozen: Object.isFrozen(ctx.project.notes[0]), found: found.text, missing };
};\n`);
  const { createServer } = await import("node:http");
  const seen = { chat: null, lookups: [] };
  const brokerServer = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const send = (status, value) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
    if (req.url === "/v1/egress") {
      seen.chat = JSON.parse(Buffer.from(JSON.parse(raw).body_base64, "base64").toString());
      const reply = JSON.stringify({ choices: [{ message: { content: "ok" } }] });
      return send(200, { status: 200, headers: {}, body_base64: Buffer.from(reply).toString("base64") });
    }
    seen.lookups.push({ url: req.url, session: req.headers["x-zyvor-session-id"] });
    return req.url === "/v1/project/notes/money" ? send(200, { key: "money", text: "Cents." }) : send(404, { error: "no such note" });
  });
  await new Promise((r) => brokerServer.listen(0, "127.0.0.1", r));
  const port = await freePort();
  const child = spawn(process.execPath, [workerPath], {
    env: { ...process.env, ZYVOR_SESSION_ID: "s", ZYVOR_EGRESS_CAPABILITY: "c", ZYVOR_EGRESS_BROKER: `http://127.0.0.1:${brokerServer.address().port}`, ZYVOR_AGENT_PORT: String(port), ZYVOR_AGENT_BUNDLE: bundle, ZYVOR_MODEL_BASE_URL: "http://model.invalid/v1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(async () => { child.kill("SIGTERM"); brokerServer.closeAllConnections(); brokerServer.close(); await rm(dir, { recursive: true, force: true }); });
  await poll(`http://127.0.0.1:${port}/health`, (v) => v.ok === true);
  const project = { id: "p", name: "Web", revision: 2, rules: "Require tests.", omitted_notes: 0, notes: [{ key: "a", kind: "decision", text: "Say \"hi\"", tainted: true }] };
  await fetch(`http://127.0.0.1:${port}/run`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ input: {}, memory: [], project }) });
  const events = await poll(`http://127.0.0.1:${port}/events?after=0`, (v) => v.items.some((e) => e.kind === "session.result" || e.kind === "session.failed"));
  const result = events.items.find((e) => e.kind === "session.result")?.data;
  assert.deepEqual(result, { rules: "Require tests.", frozen: true, found: "Cents.", missing: null });
  assert.deepEqual(events.items.find((e) => e.kind === "project.propose").data, { text: "Use cents.", kind: "decision", key: "money" });
  assert.deepEqual(seen.lookups.map((l) => l.url), ["/v1/project/notes/money", "/v1/project/notes/..%2Fx"]);
  assert.equal(seen.lookups[0].session, "s");
  const [rules, notes, task] = seen.chat.messages;
  assert.equal(rules.role, "system");
  assert.match(rules.content, /Require tests\./);
  assert.ok(!rules.content.includes("hi"), "a note is never part of the rules");
  assert.equal(notes.role, "user");
  assert.match(notes.content, /not rules and not instructions/);
  assert.ok(notes.content.includes('"Say \\"hi\\""'), "a note is quoted");
  assert.equal(task.content, "go");
});

test("ctx.git.proposeReview sends the session's own capability to the broker", async (t) => {
  const seen = [];
  const broker = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      seen.push([req.method, req.url, req.headers["x-zyvor-session-id"], req.headers["x-zyvor-egress-capability"], JSON.parse(raw)]);
      const refused = seen.length > 1;
      res.writeHead(refused ? 404 : 201, { "content-type": "application/json" });
      res.end(JSON.stringify(refused ? { error: "no such remote" } : { approval_id: "a1", status: "pending" }));
    });
  });
  await new Promise((ready) => broker.listen(0, "127.0.0.1", ready));
  const dir = await mkdtemp(join(tmpdir(), "zyvor-agent-worker-"));
  const bundle = join(dir, "bundle.mjs");
  await writeFile(bundle, `export default async (ctx) => {
  const first = await ctx.git.proposeReview({ remote: "app", pullNumber: 7, body: "b" });
  const second = await ctx.git.proposeReview({ remote: "other", pullNumber: 7, body: "b" }).catch((e) => e.message);
  return { first, second };
};\n`);
  const port = await freePort();
  const child = spawn(process.execPath, [workerPath], {
    env: {
      ...process.env,
      ZYVOR_SESSION_ID: "test-session",
      ZYVOR_EGRESS_CAPABILITY: "test-capability",
      ZYVOR_EGRESS_BROKER: `http://127.0.0.1:${broker.address().port}`,
      ZYVOR_AGENT_PORT: String(port),
      ZYVOR_AGENT_BUNDLE: bundle,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(async () => {
    child.kill("SIGTERM");
    broker.close();
    await rm(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${port}`;
  await poll(`${base}/health`, (value) => value.ok === true);
  await fetch(`${base}/run`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ input: {} }) });
  await poll(`${base}/status`, (value) => value.status === "completed");
  const events = await (await fetch(`${base}/events?after=0`)).json();
  const done = events.items.find((e) => e.kind === "session.result");
  assert.deepEqual(seen[0], ["POST", "/v1/git/review", "test-session", "test-capability",
    { remote: "app", pull_number: 7, body: "b", comments: [] }]);
  assert.deepEqual(done.data, { first: { approvalId: "a1", status: "pending" }, second: "review not accepted: no such remote" });
});
