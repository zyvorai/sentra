import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Sentra, Fabric } from "../src/index.js";

const cwd = fileURLToPath(new URL("../", import.meta.url));

test("Fabric is a deprecated alias of Sentra", () => {
  assert.equal(Fabric, Sentra);
});

test("package exposes sentra-agent and the old fabric-agent alias on one file", async () => {
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.bin["sentra-agent"], "./src/cli.js");
  assert.equal(pkg.bin["fabric-agent"], pkg.bin["sentra-agent"]);
});

async function hit(env) {
  // Which listener receives the deploy request proves which variable the CLI used.
  const seen = [];
  const mk = () => new Promise(res => {
    const srv = createServer((req, rsp) => { seen.push(srv.address().port); rsp.statusCode = 500; rsp.end("{}"); });
    srv.listen(0, "127.0.0.1", () => res(srv));
  });
  const [a, b] = [await mk(), await mk()];
  const urls = { A: `http://127.0.0.1:${a.address().port}`, B: `http://127.0.0.1:${b.address().port}` };
  const clean = { ...process.env };
  for (const k of Object.keys(clean)) if (/^(SENTRA|FABRIC)_AGENT_/.test(k)) delete clean[k];
  await new Promise(resolve => execFile(process.execPath,
    ["src/cli.js", "deploy", "examples/routed-agent.ts", "--name", "x", "--template", "t"],
    { cwd, timeout: 20000, env: { ...clean, ...env(urls) } }, () => resolve()));
  a.close(); b.close();
  return { seen, ports: { A: a.address?.()?.port, urls } };
}

test("SENTRA_AGENT_URL wins and FABRIC_AGENT_URL still works as a fallback", async () => {
  const portOf = u => Number(new URL(u).port);
  let r = await hit(u => ({ SENTRA_AGENT_URL: u.A }));
  assert.deepEqual(r.seen, [portOf(r.ports.urls.A)]);
  r = await hit(u => ({ FABRIC_AGENT_URL: u.A }));
  assert.deepEqual(r.seen, [portOf(r.ports.urls.A)]);
  r = await hit(u => ({ SENTRA_AGENT_URL: u.A, FABRIC_AGENT_URL: u.B }));
  assert.deepEqual(r.seen, [portOf(r.ports.urls.A)]);
});
