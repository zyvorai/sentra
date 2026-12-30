// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { execFile } from "node:child_process";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseProjectArgs, projectCommand, visible } from "../src/project-cli.js";

const ID = "11111111-1111-4111-8111-111111111111";
const NOTE = "22222222-2222-4222-8222-222222222222";
const note = (over = {}) => ({ id: NOTE, key: "money", kind: "decision", text: "Cents.", ...over });
const CONTEXT = {
  revision: 4, rules: "Require \"tests\".\nNo force pushes.", notes: [note()],
  proposals: [note({ text: "Floats.\u001b[2K\u202e", agent: "coder", user_id: "ana", tainted: true, replaces: note() })],
};

async function exec(args, { status } = {}) {
  const calls = [];
  const out = [];
  const errors = [];
  const fetch = async (url, init) => {
    const path = new URL(url).pathname;
    calls.push({ method: init.method, path, body: init.body && JSON.parse(init.body), auth: init.headers.authorization });
    if (status) return Response.json({ error: "no" }, { status });
    if (path === "/v1/projects") return Response.json({ items: [{ id: ID, name: "Web", owner: "ana", agents: ["coder"] }] });
    if (path.endsWith("/context")) return Response.json(init.method === "PUT" ? { revision: 5 } : CONTEXT);
    if (path.includes("/members/")) return Response.json({ id: ID, name: "Web", owner: "ana", members: [] });
    if (init.method === "DELETE") return new Response(null, { status: 204 });
    return Response.json(note());
  };
  const code = await projectCommand(args, { fetch, log: (l) => out.push(l), error: (l) => errors.push(l), env: { SENTRA_AGENT_TOKEN: "t" } });
  return { code, calls, out: out.join("\n"), errors: errors.join("\n") };
}

test("members and settings send the route and body the runtime expects", async () => {
  const sent = async (args) => (await exec(args)).calls.map((c) => [c.method, c.path.replace(ID, "P"), c.body]);
  assert.deepEqual(await sent(["member", "set", ID, "kim", "--role", "approver"]), [["PUT", "/v1/projects/P/members/kim", { role: "approver" }]]);
  assert.deepEqual(await sent(["member", "set", ID, "bob"]), [["PUT", "/v1/projects/P/members/bob", { role: "member" }]]);
  assert.deepEqual(await sent(["member", "remove", ID, "bob"]), [["DELETE", "/v1/projects/P/members/bob", undefined]]);
  assert.deepEqual(await sent(["settings", ID]), [["GET", "/v1/projects/P", undefined]]);
  assert.deepEqual(await sent(["settings", ID, "--models", "a, b", "--tools", "files/read_file"]),
    [["PATCH", "/v1/projects/P", { preferred_models: ["a", "b"], allowed_tools: ["files/read_file"] }]]);
  assert.deepEqual(await sent(["settings", ID, "--no-tools"]), [["PATCH", "/v1/projects/P", { allowed_tools: [] }]]);
  assert.deepEqual(await sent(["settings", ID, "--any-tool"]), [["PATCH", "/v1/projects/P", { allowed_tools: null }]]);
  for (const bad of [["member", "set", ID, "kim", "--role", "admin"], ["settings", ID, "--no-tools", "--any-tool"], ["context", ID, "--no-tools"]]) {
    assert.equal((await exec(bad)).calls.length, 0, bad.join(" "));
  }
});

test("context shows ids and escapes what a session wrote", async () => {
  const r = await exec(["context", "web"]);
  assert.equal(r.code, 0);
  assert.deepEqual(r.calls.map((c) => c.path), ["/v1/projects", `/v1/projects/${ID}/context`]);
  assert.equal(r.calls[0].auth, "Bearer t");
  assert.match(r.out, /revision 4/);
  assert.match(r.out, /  Require "tests"\.\n  No force pushes\./);
  assert.ok(r.out.includes('"Floats.\\u001b[2K\\u202e"'), r.out);
  assert.doesNotMatch(r.out, /[\u001b\u202e]/);
  assert.match(r.out, /read untrusted content/);
  assert.match(r.out, /replaces: "Cents\."/);
  assert.equal(visible("a\u009b\u200b"), '"a\\u009b\\u200b"');
});

test("each change sends the route and body the runtime expects", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "projectcli-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "rules.md");
  await writeFile(file, "Require tests.\n");
  const sent = async (args) => (await exec(args)).calls.map((c) => [c.method, c.path.replace(ID, "P"), c.body]);
  assert.deepEqual(await sent(["rules", ID, file]), [["GET", "/v1/projects/P/context", undefined],
    ["PUT", "/v1/projects/P/context", { revision: 4, rules: "Require tests.\n" }]]);
  assert.deepEqual(await sent(["rules", ID, file, "--revision", "2"]), [["PUT", "/v1/projects/P/context", { revision: 2, rules: "Require tests.\n" }]]);
  assert.deepEqual(await sent(["note", "add", ID, "Cents.", "--key", "money", "--kind", "fact"]),
    [["POST", "/v1/projects/P/notes", { text: "Cents.", key: "money", kind: "fact" }]]);
  assert.deepEqual(await sent(["note", "add", ID, "--", "--force is banned"]), [["POST", "/v1/projects/P/notes", { text: "--force is banned" }]]);
  assert.deepEqual(await sent(["note", "delete", ID, NOTE]), [["DELETE", `/v1/projects/P/notes/${NOTE}`, undefined]]);
  assert.deepEqual(await sent(["approve", ID, NOTE]), [["POST", `/v1/projects/P/proposals/${NOTE}/approve`, {}]]);
  assert.deepEqual(await sent(["reject", ID, NOTE]), [["POST", `/v1/projects/P/proposals/${NOTE}/reject`, {}]]);
});

test("bad arguments are refused before anything is sent", async () => {
  for (const args of [[], ["nope"], ["context"], ["note", "rename", ID, "x"], ["approve", ID], ["list", "--yes"],
    ["note", "add", ID, "x", "--kind", "rule"], ["context", ID, "--key", "k"], ["rules", ID, "f", "--revision", "x"]]) {
    const r = await exec(args);
    assert.equal(r.code, 1, args.join(" "));
    assert.equal(r.calls.length, 0);
    assert.match(r.errors, /sentra-agent project/);
  }
  assert.equal(parseProjectArgs(["list", "--json"]).json, true);
});

test("a user token is told to use the id when a name cannot be looked up", async () => {
  await assert.rejects(exec(["context", "Web"], { status: 403 }), /use its id/);
});

test("the sentra-agent binary runs the project command against a server", async (t) => {
  const server = http.createServer((req, res) => {
    res.writeHead(req.url === "/v1/projects" ? 200 : 404, { "content-type": "application/json" });
    res.end(JSON.stringify(req.url === "/v1/projects" ? { items: [] } : { error: "project not found" }));
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  t.after(() => server.close());
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  const run = (args) => new Promise((done) => execFile(process.execPath, [cli, "project", ...args, "--url", `http://127.0.0.1:${server.address().port}`],
    (error, stdout, stderr) => done({ code: error?.code ?? 0, stdout, stderr })));
  assert.deepEqual(await run(["list"]), { code: 0, stdout: "no projects\n", stderr: "" });
  const missing = await run(["context", ID]);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /project not found/);
});

test("runs, import-runs and mine send the route the runtime expects and escape what was said", async () => {
  const calls = [];
  const out = [];
  const fetch = async (url, init) => {
    const { pathname, search } = new URL(url);
    calls.push([init.method, pathname.replace(ID, "P") + search, init.body && JSON.parse(init.body)]);
    if (pathname === "/v1/project-memberships") return Response.json({ items: [{ id: ID, name: "Web", role: "member" }] });
    if (pathname.endsWith("/import")) return Response.json({ dry_run: true, imported: [NOTE], skipped: { not_ended: 2 } });
    return Response.json({ total: 3, items: [{ session_id: NOTE, agent: "coder", status: "completed", created_at: "2026-01-01T00:00:00Z",
      user_id: null, tainted: true, omitted_turns: 0, unreadable: false, turns: [{ role: "agent", text: "Done.\u001b[2K", truncated: true }] }] });
  };
  const run = (args) => projectCommand(args, { fetch, log: (l) => out.push(l), error: (l) => out.push(l), env: {} });
  assert.equal(await run(["mine"]), 0);
  assert.equal(await run(["runs", ID]), 0);
  assert.equal(await run(["runs", ID, "--offset", "1", "--limit", "5"]), 0);
  assert.equal(await run(["import-runs", ID, "--dry-run"]), 0);
  assert.deepEqual(calls, [
    ["GET", "/v1/project-memberships", undefined],
    ["GET", "/v1/projects/P/runs", undefined],
    ["GET", "/v1/projects/P/runs?offset=1&limit=5", undefined],
    ["POST", "/v1/projects/P/runs/import", { dry_run: true }],
  ]);
  const text = out.join("\n");
  assert.match(text, /agent: "Done\.\\u001b\[2K" \(cut short\)/);
  assert.match(text, /would import 1 runs/);
  assert.match(text, /left out: not_ended 2/);
  for (const bad of [["runs", ID, "--dry-run"], ["import-runs", ID, "--limit", "1"], ["runs", ID, "--limit", "x"]]) {
    calls.length = 0;
    assert.equal(await run(bad), 1, bad.join(" "));
    assert.equal(calls.length, 0);
  }
});
