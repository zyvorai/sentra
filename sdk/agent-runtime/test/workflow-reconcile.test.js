// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reconcileWorkflow, runWorkflow } from "@zyvor/sentra-agent/workflow";

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "reconcile-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const checkpoint = join(dir, "run.json");
  const digest = "a".repeat(64);
  const plan = {
    digests: { worker: digest },
    steps: ["a", "b"].map(id => ({
      agent: "worker", id, input: { private: id }, user_id: "alice", ttl_seconds: 60,
    })),
  };
  const inventory = [];
  const sessions = {
    async createVerified(request) {
      inventory.push({ ...request, id: String(inventory.length + 1), agent_version: digest.slice(0, 12),
        created_at: "2026-01-01T00:00:00Z", expires_at: "2026-01-01T00:01:00Z" });
      throw new Error("lost");
    },
    async list() { return inventory; },
  };
  const client = { baseUrl: "http://localhost", sessions };
  await assert.rejects(runWorkflow(client, plan, { checkpoint }), /lost/);
  assert.equal(inventory.length, 2);
  const read = () => readFileSync(checkpoint, "utf8");
  const reconcile = options => reconcileWorkflow(client, plan, { checkpoint, ...options });
  return { reconcile, inventory, read, checkpoint, sessions };
}

test("one missing or ambiguous match blocks every attachment", async t => {
  const { reconcile, read, inventory } = await fixture(t);
  const before = read();
  const second = inventory.pop();
  const missing = await reconcile({ apply: true });
  assert.deepEqual(missing.rows.map(row => row.action), ["attach", "missing"]);
  assert.equal(missing.ready, false);
  assert.equal(missing.applied, false);
  inventory.push(second, { ...second, id: "another" });
  const conflict = await reconcile({ apply: true });
  assert.equal(conflict.rows[1].action, "conflict");
  assert.equal(read(), before);
  inventory.pop();
  assert.equal((await reconcile({ apply: true })).applied, true);
  const after = read();
  const again = await reconcile({ apply: true });
  assert.deepEqual(again.rows.map(row => row.action), ["confirmed", "confirmed"]);
  assert.equal(again.applied, false);
  assert.equal(read(), after);
  inventory[1].id = "replacement";
  assert.equal((await reconcile()).rows[1].action, "conflict");
});

test("recheck fresh inventory and reject differences without printing sensitive values", async t => {
  const { reconcile, read, inventory } = await fixture(t);
  const before = read();
  assert.equal((await reconcile()).ready, true);
  const original = inventory[1];
  for (const patch of [{ id: inventory[0].id }, { input: null }, { user_id: "bob" },
    { agent_version: "wrong" }, { parent_session_id: "parent" }, { shadow: true },
    { start_policy: "cold-only" }, { expires_at: original.created_at }]) {
    inventory[1] = { ...original, ...patch };
    const report = await reconcile({ apply: true });
    assert.equal(report.rows[1].action, "conflict");
    assert.doesNotMatch(JSON.stringify(report), /alice|bob|private|workflow:/);
    assert.equal(read(), before);
  }
});

test("apply respects locks, rejects nonboolean opt-in and releases after interrupted reads", async t => {
  const { checkpoint, reconcile, read, sessions } = await fixture(t);
  const before = read();
  await assert.rejects(reconcile({ apply: "false" }), TypeError);
  writeFileSync(checkpoint + ".lock", "busy");
  await assert.rejects(reconcile({ apply: true }), { code: "EEXIST" });
  rmSync(checkpoint + ".lock");
  const controller = new AbortController();
  const list = sessions.list;
  sessions.list = async () => { controller.abort(); return list(); };
  await assert.rejects(reconcile({ apply: true, signal: controller.signal }), /abort/i);
  assert.equal(read(), before);
  sessions.list = list;
  assert.equal((await reconcile({ apply: true })).applied, true);
});
