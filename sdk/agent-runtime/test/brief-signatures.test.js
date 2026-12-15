// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, createPublicKey, verify } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  createBriefEvidence, briefSignerKey, signBriefEvidence, verifyBriefSignatures,
} from "@zyvor/sentra-agent/evidence";

function fixture() {
  const documents = { objective: "Compare", sources: [{ id: "a", title: "First", text: "90% confidential" }] };
  const result = {
    status: "completed", objective: "Compare",
    sections: [{ source: "a", title: "First", claim: "private claim", quote: "90%", start: 0, end: 3 }],
  };
  const bundle = createBriefEvidence(result, documents);
  const seeds = Array.from({ length: 3 }, () => randomBytes(32).toString("hex"));
  const context = "reports.weekly";
  const signers = seeds.map((seed, i) => ({
    publicKey: briefSignerKey(seed), name: ["editor", "finance", "ops"][i], required: i === 0,
  }));
  const policy = { context, threshold: 2, signers };
  const records = seeds.map(seedHex => signBriefEvidence(bundle, documents, { seedHex, context }));
  return { bundle, documents, result, seeds, records, policy };
}

test("signature is independently verifiable and contains no seed or document", () => {
  const { bundle, records, seeds } = fixture();
  const { format, context, digest, publicKey, signature } = records[0];
  const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519",
    x: Buffer.from(publicKey, "hex").toString("base64url") }, format: "jwk" });
  const bytes = Buffer.from(JSON.stringify([format, "Ed25519", context, digest, publicKey]));
  assert.equal(verify(null, bytes, key, Buffer.from(signature, "hex")), true);
  assert.equal(digest, bundle.digest);
  assert.doesNotMatch(JSON.stringify(records), /private claim|confidential/);
  for (const seed of seeds) assert.ok(!JSON.stringify(records).includes(seed));
});

test("signature-only mode identifies locally trusted labels and leaves sources unchecked", () => {
  const { bundle, policy, records } = fixture();
  const check = verifyBriefSignatures(bundle, records.slice(0, 2), policy);
  assert.equal(check.ok, true);
  assert.deepEqual(check.accepted, ["editor", "finance"]);
  assert.equal(check.sources, null);
  assert.equal(verifyBriefSignatures(bundle, [records[0]], policy).ok, false);
  assert.equal(verifyBriefSignatures(bundle, [], policy).ok, false);
  const noEditor = verifyBriefSignatures(bundle, records.slice(1), policy);
  assert.equal(noEditor.ok, false);
  assert.deepEqual(noEditor.missing, ["editor"]);
});

test("duplicate or untrusted signatures invalidate even a sufficient set", () => {
  const { bundle, policy, records } = fixture();
  const duplicate = verifyBriefSignatures(bundle, [...records, records[0]], policy);
  assert.equal(duplicate.ok, false);
  assert.deepEqual(duplicate.rejected, [{ index: 3, reason: "duplicate" }]);
  policy.signers.pop();
  const removed = verifyBriefSignatures(bundle, records, policy);
  assert.equal(removed.ok, false);
  assert.deepEqual(removed.rejected, [{ index: 2, reason: "untrusted" }]);
  assert.equal(verifyBriefSignatures(bundle, records.slice(0, 2), policy).ok, true);
});

test("cannot move a signature to another report or purpose by editing its metadata", () => {
  const { bundle, documents, policy, records, result } = fixture();
  result.sections[0].claim = "revised claim";
  const revised = createBriefEvidence(result, documents);
  const check = (data, record) => verifyBriefSignatures(data, [record], policy).rejected[0].reason;
  assert.equal(check(revised, records[0]), "wrong_brief");
  assert.equal(check(revised, { ...records[0], digest: revised.digest }), "invalid_signature");
  assert.equal(check(bundle, { ...records[0], publicKey: records[1].publicKey }), "invalid_signature");
  policy.context = "reports.yearly";
  assert.equal(check(bundle, records[0]), "wrong_context");
  assert.equal(check(bundle, { ...records[0], context: policy.context }), "invalid_signature");
});

test("full verification catches document drift even when signatures are valid", () => {
  const { bundle, documents, seeds, policy, records } = fixture();
  assert.equal(verifyBriefSignatures(bundle, records, policy, { documents }).sources.ok, true);
  documents.sources[0].text += " correction";
  const check = verifyBriefSignatures(bundle, records, policy, { documents });
  assert.equal(check.ok, false);
  assert.equal(check.sources.issues[0].kind, "content_changed");
  assert.throws(() => signBriefEvidence(bundle, documents, { context: policy.context, seedHex: seeds[0] }), /source/);
});

test("invalid trust policies and unexpected detached fields fail closed", () => {
  const { bundle, records, policy } = fixture();
  for (const change of [{ threshold: 0 }, { threshold: 4 }, { threshold: true }, { context: "" },
    { signers: [] }, { signers: Array(33).fill(policy.signers[0]) },
    { signers: [policy.signers[0], { ...policy.signers[0], name: "other" }] },
    { signers: [policy.signers[0], { ...policy.signers[1], name: "editor" }] },
    { signers: [{ ...policy.signers[0], required: "true" }, policy.signers[1]] },
    { minimum: 1 }]) {
    assert.throws(() => verifyBriefSignatures(bundle, records, { ...policy, ...change }));
  }
  for (const change of [{ signature: "00" }, { name: "editor" }, { format: "other" }, { context: "\n" }]) {
    assert.throws(() => verifyBriefSignatures(bundle, [{ ...records[0], ...change }], policy));
  }
  assert.throws(() => verifyBriefSignatures(bundle, Array(33).fill(records[0]), policy));
});

test("validating checksums and independent pins precedes signing and verification", () => {
  const { bundle, documents, seeds, policy, records } = fixture();
  const options = { context: policy.context, seedHex: seeds[0], expectedDigest: "0".repeat(64) };
  assert.throws(() => signBriefEvidence(bundle, documents, options), /unexpected brief digest/);
  assert.throws(() => verifyBriefSignatures(bundle, records, policy, options), /unexpected brief digest/);
  bundle.sections[0].claim = "tampered";
  assert.throws(() => verifyBriefSignatures(bundle, records, policy), /checksum/);
  assert.throws(() => signBriefEvidence(bundle, documents, options), /checksum/);
});

test("offline CLI generates private keys and gates rendering on both checks", t => {
  const { bundle, documents } = fixture();
  const cwd = mkdtempSync(join(tmpdir(), "brief-signature-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const path = name => join(cwd, name);
  const save = (name, data) => writeFileSync(path(name), JSON.stringify(data));
  const script = fileURLToPath(new URL("../examples/brief-signatures.mjs", import.meta.url));
  const cli = (...args) => spawnSync(process.execPath, [script, ...args], { cwd, encoding: "utf8" });
  save("brief", bundle);
  save("input", documents);
  const signers = [];
  for (const name of ["editor", "reviewer"]) {
    const gen = cli("keygen", name);
    assert.equal(gen.status, 0);
    const publicKey = gen.stdout.trim();
    assert.equal(cli("public", name).stdout.trim(), publicKey);
    assert.equal(cli("keygen", name).status, 2);
    if (process.platform !== "win32") assert.equal(statSync(path(name)).mode & 0o077, 0);
    const sign = cli("sign", "brief", "input", "docs", name, name + ".sig", bundle.digest);
    assert.equal(sign.status, 0);
    assert.ok(!sign.stdout.includes(readFileSync(path(name), "utf8").trim()));
    signers.push({ name, publicKey });
  }
  save("policy", { context: "docs", signers, threshold: 2 });
  const files = ["editor.sig", "reviewer.sig"];
  assert.equal(cli("check", "brief", "policy", ...files).status, 0);
  assert.equal(cli("verify", "brief", "policy", "input", ...files).status, 0);
  const render = (...sigs) => cli("render", "brief", "policy", "input", "out.html", ...sigs);
  assert.equal(render("editor.sig").status, 1);
  assert.equal(existsSync(path("out.html")), false);
  assert.equal(render(...files).status, 0);
  assert.equal(render(...files).status, 2);
  documents.sources[0].text += " changed";
  save("input", documents);
  assert.equal(cli("verify", "brief", "policy", "input", ...files).status, 1);
  assert.equal(cli("check", "brief", "policy", ...files).status, 0);
  if (process.platform !== "win32") {
    chmodSync(path("editor"), 0o644);
    assert.equal(cli("public", "editor").status, 2);
  }
});
