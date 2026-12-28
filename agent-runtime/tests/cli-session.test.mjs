// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";

// Bind only loopback and let the kernel choose the test port.
const boot = `
  import http from 'node:http';
  const listen = http.Server.prototype.listen;
  http.Server.prototype.listen = function(port, host, callback) {
    const main = host === '0.0.0.0';
    return listen.call(this, 0, '127.0.0.1', () => {
      callback();
      if (main) process.send(this.address().port);
    });
  };
  await import(process.argv[1]);
`;

for (const runtime of ["gemini", "codex", "claude", "opencode"]) {
  test(runtime + " CLI preserves skill files and waits on unterminated approval", {timeout:12000}, async t => {
    const dir = await mkdtemp(join(tmpdir(), "sentra-cli-"));
    t.after(() => rm(dir, {recursive:true, force:true}));
    const bundle = join(dir, "bundle");
    await writeFile(bundle, JSON.stringify({instructions:"rule", files:{
      "AGENTS.md":"team instructions", "skills/example/SKILL.md":"test skill"
    }}));
    const script = `#!${process.execPath}
      const fs = require('node:fs'), assert = require('node:assert/strict');
      const read = name => fs.readFileSync(name, "utf8");
      assert.equal(read("AGENTS.md"), "team instructions");
      assert.equal(read("skills/example/SKILL.md"), "test skill");
      if (!fs.existsSync("progress")) {
        assert.match(read("PROMPT.md"), /from untrusted content/);
        fs.writeFileSync("progress", "step one");
        process.stderr.write("ZYVOR_APPROVAL ignored\\n");
        const request = "ZYVOR_APPROVAL Continue ₹?";
        const bytes = Buffer.from(${runtime === "claude"
          ? 'JSON.stringify({type:"assistant",message:{content:[{type:"text",text:request}]}})'
          : "request"});
        const cut = bytes.indexOf("₹") + 1;
        process.stdout.write(bytes.subarray(0, cut));
        setTimeout(() => process.stdout.write(bytes.subarray(cut)), 15);
      } else {
        assert.equal(read("progress"), "step one");
        assert.match(read("PROMPT.md"), /Operator decision:\\napproved/);
        process.stdout.write("done");
      }`;
    await writeFile(join(dir, runtime), script, {mode:0o700});
    const child = spawn(process.execPath, ["--input-type=module","-e",boot,
      new URL("../src/harness.mjs", import.meta.url).href], {
      stdio:["ignore","ignore","inherit","ipc"],
      env:{PATH:dir, HOME:dir, ZYVOR_SESSION_ID:"local", ZYVOR_EGRESS_CAPABILITY:"test",
        ZYVOR_EGRESS_BROKER:"http://127.0.0.1:1", ZYVOR_AGENT_RUNTIME:runtime,
        ZYVOR_AGENT_BUNDLE:bundle, ZYVOR_HARNESS_WORKSPACE:join(dir,"workspace")}
    });
    t.after(() => child.kill());
    const [port] = await once(child,"message",{signal:AbortSignal.timeout(4000)});
    async function call(path, body) {
      const res = await fetch("http://127.0.0.1:" + port + path,
        body ? {method:"POST",body:JSON.stringify(body)} : {});
      assert.ok(res.ok);
      return res.json();
    }
    async function waitFor(target) {
      for (let i=0; i<100; i++) {
        const {status,error} = await call("/status");
        assert.notEqual(status,"failed",error);
        if (status === target) return;
        await sleep(25);
      }
      assert.fail("never reached " + target);
    }
    await call("/run",{input:"review",memory:[{text:"fixture",kind:"note",tainted:true}]});
    await waitFor("waiting");
    const checkpoint = await call("/checkpoint",{});
    assert.equal(checkpoint.state,"waiting");
    const {items} = await call("/events");
    assert.deepEqual(items.filter(e => e.kind === "approval.requested").map(e=>e.data.prompt),
      ["Continue ₹?"]);
    await call("/steer",{message:"approved"});
    await waitFor("completed");
    const tail = await call("/events?after="+checkpoint.seq);
    assert.ok(tail.items.some(e=>e.kind==="session.log" && e.data.line==="done"));
    assert.equal(tail.items.at(-1).kind,"session.result");
  });
}

// With tool hooks on, a run whose start hook never fired must not be allowed to carry on.
for (const active of [true, false]) {
  test("claude with tool hooks " + (active ? "runs once the hooks are active" : "fails when the hooks did not run"), {timeout:12000}, async t => {
    const dir = await mkdtemp(join(tmpdir(), "sentra-cli-"));
    t.after(() => rm(dir, {recursive:true, force:true}));
    const bundle = join(dir, "bundle"), marker = join(dir, "hooks.active");
    await writeFile(bundle, "rule");
    // A marker left by an earlier run does not count.
    await writeFile(marker, "stale");
    await writeFile(join(dir, "claude"), `#!${process.execPath}
      const fs = require('node:fs');
      if (${active}) fs.writeFileSync(${JSON.stringify(marker)}, 'active');
      process.stdout.write(JSON.stringify({type:"assistant",message:{content:[{type:"text",text:"done"}]}}) + "\\n");
      ${active ? "" : "setTimeout(() => {}, 30000);"}`, {mode:0o700});
    const child = spawn(process.execPath, ["--input-type=module","-e",boot,
      new URL("../src/harness.mjs", import.meta.url).href], {
      stdio:["ignore","ignore","inherit","ipc"],
      env:{PATH:dir, HOME:dir, ZYVOR_SESSION_ID:"local", ZYVOR_EGRESS_CAPABILITY:"test",
        ZYVOR_EGRESS_BROKER:"http://127.0.0.1:1", ZYVOR_AGENT_RUNTIME:"claude", ZYVOR_TOOL_HOOKS:marker,
        ZYVOR_AGENT_BUNDLE:bundle, ZYVOR_HARNESS_WORKSPACE:join(dir,"workspace")}
    });
    t.after(() => child.kill());
    const [port] = await once(child,"message",{signal:AbortSignal.timeout(4000)});
    const url = "http://127.0.0.1:" + port;
    await fetch(url + "/run", {method:"POST", body:JSON.stringify({input:"go"})});
    const expected = active ? "completed" : "failed";
    let status;
    for (let i = 0; i < 200; i++) {
      status = await (await fetch(url + "/status")).json();
      if (status.status !== "running") break;
      await sleep(25);
    }
    assert.equal(status.status, expected, status.error);
    if (!active) assert.match(status.error, /tool hooks .* did not run/);
  });
}
