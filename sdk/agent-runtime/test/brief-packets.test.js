// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  addBriefSignature, briefSignerKey, createBriefEvidence, createBriefPacket, inspectBriefPacket,
  mergeBriefPackets, renderBriefPacket, signBriefEvidence, signBriefPacket,
} from "@zyvor/sentra-agent/evidence";

function setup() {
  const docs = { objective: "Summarize", sources: [{ id: "one", title: "Log", text: "Done. Private appendix." }] };
  const result = {
    status: "completed", objective: docs.objective,
    sections: [{ source: "one", title: "Log", claim: "Done", quote: "Done.", start: 0, end: 5 }],
  };
  const bundle = createBriefEvidence(result, docs);
  const seeds = Array.from({ length: 3 }, () => randomBytes(32).toString("hex"));
  const policy = {
    context: "quarterly", threshold: 2,
    signers: seeds.map((seed, i) => ({
      name: ["mandatory-editor", "finance", "analyst"][i], publicKey: briefSignerKey(seed), required: i === 0,
    })),
  };
  const packet = createBriefPacket(bundle, policy);
  const sign = (i, input = packet) => signBriefPacket(input, docs, policy, { seedHex: seeds[i] });
  return { docs, result, bundle, seeds, policy, packet, sign };
}

test("independent copies merge deterministically without changing their inputs", () => {
  const { packet, policy, docs, seeds, sign } = setup();
  const left = sign(0), right = sign(1);
  const merged = mergeBriefPackets([left, right, left], policy);
  assert.deepEqual(merged, mergeBriefPackets([right, left], policy));
  assert.equal(merged.signatures.length, 2);
  assert.equal(left.signatures.length, 1);
  assert.deepEqual(packet.signatures, []);
  assert.equal(inspectBriefPacket(merged, policy).state, "signed");
  assert.equal(inspectBriefPacket(merged, policy, { documents: docs }).state, "verified");
  assert.match(renderBriefPacket(merged, docs, policy), /Summarize/);
  const wire = JSON.stringify(merged);
  assert.doesNotMatch(wire, /Private appendix|mandatory-editor|threshold|required|signers/);
  for (const seed of seeds) assert.ok(!wire.includes(seed));
  merged.bundle.sections[0].claim = "modified";
  assert.equal(left.bundle.sections[0].claim, "Done");
});

test("counts mandatory signers toward the threshold without double counting", () => {
  const { policy, packet, sign } = setup();
  assert.equal(inspectBriefPacket(packet, policy).additionalNeeded, 2);
  const pending = inspectBriefPacket(sign(1), policy);
  assert.equal(pending.additionalNeeded, 1);
  assert.deepEqual(pending.outstanding, ["mandatory-editor", "analyst"]);
  const two = sign(2, sign(1));
  const check = inspectBriefPacket(two, policy);
  assert.equal(check.state, "pending");
  assert.equal(check.additionalNeeded, 1);
  assert.deepEqual(check.missing, ["mandatory-editor"]);
  assert.equal(inspectBriefPacket(sign(0, two), policy).additionalNeeded, 0);
  policy.signers.forEach(s => { s.required = true; });
  assert.equal(inspectBriefPacket(packet, policy).additionalNeeded, 3);
});

test("detached signature import supports old reviews and idempotent additions", () => {
  const { docs, policy, bundle, seeds, packet, sign } = setup();
  const record = signBriefEvidence(bundle, docs, { context: policy.context, seedHex: seeds[0] });
  const imported = createBriefPacket(bundle, policy, { signatures: [record] });
  assert.deepEqual(imported, addBriefSignature(packet, record, policy));
  assert.deepEqual(addBriefSignature(imported, record, policy), imported);
  assert.deepEqual(sign(0, imported), imported);
  assert.throws(() => createBriefPacket(bundle, policy, { signatures: [record, record] }), /rejected/);
  const altered = { ...record, signature: "00".repeat(64) };
  assert.throws(() => addBriefSignature(imported, altered, policy), /rejected/);
});

test("a valid copy cannot hide a corrupt signature for the same key", () => {
  const { sign, policy } = setup();
  const valid = sign(0);
  const bad = structuredClone(valid);
  bad.signatures[0].signature = "00".repeat(64);
  const report = inspectBriefPacket(bad, policy);
  assert.equal(report.state, "invalid");
  assert.equal(report.additionalNeeded, null);
  for (const set of [[valid, bad], [bad, valid]]) {
    assert.throws(() => mergeBriefPackets(set, policy), /rejected/);
  }
});

test("policies come from the recipient and can change after collection", () => {
  const { packet, sign, policy, docs } = setup();
  const full = sign(1, sign(0));
  assert.throws(() => inspectBriefPacket({ ...packet, policy }, policy), /invalid/);
  assert.throws(() => inspectBriefPacket({ ...packet, ok: true }, policy), /invalid/);
  assert.throws(() => inspectBriefPacket({ ...packet, format: "future" }, policy), /invalid/);
  policy.signers[0].name = "local-alias";
  assert.ok(inspectBriefPacket(full, policy).accepted.includes("local-alias"));
  policy.signers.shift();
  assert.equal(inspectBriefPacket(full, policy).state, "invalid");
  assert.throws(() => renderBriefPacket(full, docs, policy));
  assert.throws(() => sign(0), /outside local policy/);
});

test("rejects mixed objectives, revisions and review contexts", () => {
  const { result, docs, packet, policy, sign } = setup();
  result.sections[0].claim = "Another claim";
  const other = createBriefPacket(createBriefEvidence(result, docs), policy);
  assert.throws(() => mergeBriefPackets([sign(0), other], policy), /digest/);
  assert.throws(() => mergeBriefPackets([packet, { ...packet, context: "different" }], policy), /context/);
  assert.throws(() => mergeBriefPackets([packet], policy));
  assert.throws(() => mergeBriefPackets(Array(33).fill(packet), policy));
  assert.throws(() => inspectBriefPacket(packet, policy, { expectedDigest: "other" }), /digest/);
});

test("drift blocks signing and rendering even when signatures alone pass", () => {
  const { docs, policy, sign } = setup();
  const pending = sign(0);
  const full = sign(1, pending);
  assert.throws(() => renderBriefPacket(pending, docs, policy));
  docs.sources[0].text += " changed";
  assert.equal(inspectBriefPacket(full, policy).state, "signed");
  assert.equal(inspectBriefPacket(full, policy, { documents: docs }).state, "invalid");
  assert.throws(() => sign(2, full), /changed sources/);
  assert.throws(() => renderBriefPacket(full, docs, policy));
  assert.throws(() => renderBriefPacket(full, undefined, policy));
});

test("packet CLI collects separate reviews, verifies and writes a private report offline", t => {
  const cwd = mkdtempSync(join(tmpdir(), "sentra-packet-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const script = fileURLToPath(new URL("../examples/brief-signatures.mjs", import.meta.url));
  const cli = (...args) => spawnSync(process.execPath, [script, "packet", ...args], { cwd, encoding: "utf8" });
  const { docs, bundle, seeds, policy, sign } = setup();
  for (const [file, value] of Object.entries({ docs, bundle, policy, detached: sign(2).signatures[0] })) {
    writeFileSync(join(cwd, file), JSON.stringify(value));
  }
  for (const index of [0, 1]) writeFileSync(join(cwd, "key" + index), seeds[index], { mode: 0o600 });
  assert.equal(cli("init", "policy", "start", "bundle").status, 0);
  assert.equal(cli("init", "policy", "start", "bundle").status, 2);
  assert.equal(cli("status", "policy", "start").status, 1);
  assert.equal(cli("sign", "policy", "a", "start", "docs", "key0", bundle.digest).status, 0);
  assert.equal(cli("sign", "policy", "b", "start", "docs", "key1").status, 0);
  assert.equal(cli("render", "policy", "report", "a", "docs").status, 2);
  assert.ok(!existsSync(join(cwd, "report")));
  assert.equal(cli("merge", "policy", "final", "a", "b").status, 0);
  assert.equal(cli("add", "policy", "all", "final", "detached").status, 0);
  const check = cli("status", "policy", "all", "docs");
  assert.equal(check.status, 0);
  assert.equal(JSON.parse(check.stdout).state, "verified");
  assert.equal(JSON.parse(cli("status", "policy", "all").stdout).state, "signed");
  assert.equal(cli("render", "policy", "report", "final", "docs").status, 0);
  assert.equal(cli("render", "policy", "report", "final", "docs").status, 2);
  assert.ok(readFileSync(join(cwd, "report"), "utf8").includes(bundle.digest));
  if (process.platform !== "win32") assert.equal(statSync(join(cwd, "all")).mode & 0o077, 0);
});
