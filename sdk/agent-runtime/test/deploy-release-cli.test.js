// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const VERSION = "bbbbbbbbbbbb";

// The real command against a stand-in runtime: deploy answers `status`, the release then reads `state`.
async function deploy(t, { status, state = "released" }, flags) {
  const paths = [];
  const server = createServer((req, res) => {
    paths.push(`${req.method} ${req.url}`);
    const posted = req.method === "POST";
    const body = posted ? { name: "bot", version: VERSION, digest_sha256: "d" }
      : { agent: "bot", version: VERSION, baseline_version: "aaaaaaaaaaaa", live_version: null, state, reason: null, evals: [] };
    req.resume().on("end", () => res.writeHead(posted ? status : 200, { "content-type": "application/json" }).end(JSON.stringify(body)));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const dir = await mkdtemp(join(tmpdir(), "deploy-"));
  t.after(async () => { server.close(); await rm(dir, { recursive: true, force: true }); });
  const entry = join(dir, "PROMPT.md");
  await writeFile(entry, "do the thing");
  const args = [CLI, "deploy", entry, "--name", "bot", "--template", "t", "--runtime", "claude",
    "--url", `http://127.0.0.1:${server.address().port}`, ...flags];
  const result = await new Promise((resolve) => execFile(process.execPath, args, { env: {} },
    (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr })));
  return { ...result, paths };
}

test("a version still being scored is not reported as deployed", async (t) => {
  const r = await deploy(t, { status: 202 }, []);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /Stored \(being scored, not live yet\) bot@bbbbbbbbbbbb/);
  assert.equal(r.paths.length, 1);
});

test("--wait-release exits with the gate's verdict", async (t) => {
  const released = await deploy(t, { status: 202 }, ["--wait-release"]);
  assert.equal(released.code, 0, released.stderr);
  assert.deepEqual(released.paths, ["POST /v1/agents", "GET /v1/agents/bot/release"]);
  const bounded = await deploy(t, { status: 202 }, ["--wait-release", "--release-timeout", "5"]);
  assert.equal(bounded.code, 0);
  const refused = await deploy(t, { status: 202, state: "held" }, ["--wait-release"]);
  assert.equal(refused.code, 2);
});

test("--wait-release has nothing to wait for when the deploy went live at once", async (t) => {
  const r = await deploy(t, { status: 201 }, ["--wait-release"]);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /^Deployed bot@/);
  assert.equal(r.paths.length, 1);
  assert.equal((await deploy(t, { status: 201 }, ["--release-timeout", "5"])).code, 1);
});
