// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
// The guest shim passes a streamed broker answer on as it arrives, and a cut one as a cut one.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";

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

for (const cut of [false, true]) {
  test(cut ? "a cut stream does not look complete" : "a stream reaches the CLI before the broker ends it", { timeout: 12000 }, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "sentra-stream-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    let open;
    const broker = http.createServer(async (req, res) => {
      if (req.url === "/got") {
        res.end();
        // Only now that the CLI holds the first event does the rest follow.
        if (cut) open.socket.destroy();
        else open.end("data: two\n\n");
        return;
      }
      assert.equal(req.headers["x-sentra-stream"], "1");
      for await (const _ of req);
      open = res;
      res.writeHead(200, { "content-type": "application/vnd.sentra.stream" });
      // The head line is split, as a network may split it.
      res.write('{"status":200,"headers":{"content-type":"text/event-st');
      await sleep(20);
      res.write('ream","content-length":"3"}}\ndata: one\n\n');
    });
    broker.listen(0, "127.0.0.1");
    await once(broker, "listening");
    t.after(() => { broker.closeAllConnections(); broker.close(); });

    const bundle = join(dir, "bundle");
    await writeFile(bundle, JSON.stringify({ instructions: "rule", files: {} }));
    await writeFile(join(dir, "claude"), `#!${process.execPath}
      (async () => {
        const response = await fetch(process.env.ANTHROPIC_BASE_URL + "/v1/messages", { method: "POST", body: "{}" });
        const reader = response.body.getReader();
        let text = "", told = false, cut = false;
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            text += Buffer.from(value).toString();
            if (!told && text.includes("one")) { told = true; await fetch(process.env.ZYVOR_EGRESS_BROKER + "/got"); }
          }
        } catch { cut = true; }
        process.stdout.write("result " + JSON.stringify({ status: response.status, type: response.headers.get("content-type"), text, cut }) + "\\n");
      })();`, { mode: 0o700 });

    const child = spawn(process.execPath, ["--input-type=module", "-e", boot,
      new URL("../src/harness.mjs", import.meta.url).href], {
      stdio: ["ignore", "ignore", "inherit", "ipc"],
      env: { PATH: dir, HOME: dir, ZYVOR_SESSION_ID: "local", ZYVOR_EGRESS_CAPABILITY: "test",
        ZYVOR_EGRESS_BROKER: `http://127.0.0.1:${broker.address().port}`, ZYVOR_AGENT_RUNTIME: "claude",
        ZYVOR_AGENT_BUNDLE: bundle, ZYVOR_HARNESS_WORKSPACE: join(dir, "workspace") },
    });
    t.after(() => child.kill());
    const [port] = await once(child, "message", { signal: AbortSignal.timeout(4000) });
    const base = `http://127.0.0.1:${port}`;
    await fetch(`${base}/run`, { method: "POST", body: JSON.stringify({ input: "go" }) });
    let line;
    for (let i = 0; i < 200 && !line; i++) {
      const { items } = await (await fetch(`${base}/events`)).json();
      line = items.find((e) => e.kind === "session.log" && e.data.line.startsWith("result "))?.data.line;
      await sleep(25);
    }
    assert.ok(line, "the CLI never finished reading");
    const result = JSON.parse(line.slice("result ".length));
    assert.equal(result.status, 200);
    assert.equal(result.type, "text/event-stream");
    assert.equal(result.cut, cut);
    assert.equal(result.text, cut ? "data: one\n\n" : "data: one\n\ndata: two\n\n");
  });
}
