// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { createPublicKey, verify } from "node:crypto";
import { publicKeyHex, signBytes } from "./sign.js";
import { checkedBriefDigest, verifyBriefEvidence } from "./brief-evidence.js";

const format = "sentra-brief-signature-v1";
const prefix = Buffer.from("302a300506032b6570032100", "hex");
const hash = /^[0-9a-f]{64}$/;
const signature = /^[0-9a-f]{128}$/;
const maxKeys = 32;

function fields(value, allowed) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).some(key => !allowed.includes(key))) {
    throw new TypeError("unexpected brief signature or policy fields");
  }
}

function label(value) {
  if (typeof value !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(value)) {
    throw new TypeError("invalid review context or signer label");
  }
  return value;
}

function key(value) {
  if (typeof value !== "string" || !hash.test(value)) throw new TypeError("invalid Ed25519 public key");
  return createPublicKey({
    key: Buffer.concat([prefix, Buffer.from(value, "hex")]), format: "der", type: "spki",
  });
}

// A domain-separated message binds the report, the intended review context and
// the signing key. The order is fixed regardless of the transport's key order.
function message({ context, digest, publicKey }) {
  return Buffer.from(JSON.stringify([format, "Ed25519", context, digest, publicKey]), "utf8");
}

export function briefSignerKey(seedHex) {
  return publicKeyHex(seedHex);
}

export function signBriefEvidence(bundle, documents, { seedHex, context, expectedDigest }) {
  const check = verifyBriefEvidence(bundle, documents, { expectedDigest });
  if (!check.ok) throw new Error("source verification failed");
  const record = {
    format, context: label(context), digest: check.digest, publicKey: publicKeyHex(seedHex),
  };
  return { ...record, signature: signBytes(message(record), seedHex) };
}

function trustPolicy(policy) {
  fields(policy, ["context", "threshold", "signers"]);
  const context = label(policy.context);
  const { signers, threshold } = policy;
  if (!Array.isArray(signers) || signers.length < 1 || signers.length > maxKeys ||
      !Number.isInteger(threshold) || threshold < 1 || threshold > signers.length) {
    throw new TypeError("invalid signer count or threshold");
  }
  const trusted = new Map();
  const names = new Set();
  for (const signer of signers) {
    fields(signer, ["name", "publicKey", "required"]);
    const { name, publicKey, required = false } = signer;
    if (typeof required !== "boolean") throw new TypeError("required must be boolean");
    if (names.has(label(name)) || trusted.has(publicKey)) throw new Error("duplicate signer in trust policy");
    names.add(name);
    trusted.set(publicKey, { name, key: key(publicKey), required });
  }
  return { trusted, threshold, context };
}

function validateRecord(record) {
  fields(record, ["format", "context", "digest", "publicKey", "signature"]);
  if (record.format !== format || typeof record.digest !== "string" || !hash.test(record.digest) ||
      typeof record.publicKey !== "string" || !hash.test(record.publicKey) ||
      typeof record.signature !== "string" || !signature.test(record.signature)) {
    throw new TypeError("invalid detached signature");
  }
  label(record.context);
}

/** Never infer trust from keys or names supplied by the sender. */
export function verifyBriefSignatures(bundle, records, policy, { documents, expectedDigest } = {}) {
  const digest = checkedBriefDigest(bundle);
  if (expectedDigest !== undefined && digest !== expectedDigest) throw new Error("unexpected brief digest");
  const { trusted, threshold, context } = trustPolicy(policy);
  if (!Array.isArray(records) || records.length > maxKeys) throw new TypeError("expected at most 32 signatures");

  const accepted = [], rejected = [], seen = new Set();
  for (const [index, record] of records.entries()) {
    validateRecord(record);
    const signer = trusted.get(record.publicKey);
    let reason;
    if (seen.has(record.publicKey)) reason = "duplicate";
    else if (!signer) reason = "untrusted";
    else if (record.context !== context) reason = "wrong_context";
    else if (record.digest !== digest) reason = "wrong_brief";
    else if (!verify(null, message(record), signer.key, Buffer.from(record.signature, "hex"))) {
      reason = "invalid_signature";
    }
    seen.add(record.publicKey);
    if (reason) rejected.push({ index, reason });
    else accepted.push(signer.name);
  }
  const missing = [...trusted.values()].filter(s => s.required && !accepted.includes(s.name)).map(s => s.name);
  const sources = documents === undefined ? null : verifyBriefEvidence(bundle, documents);
  const ok = rejected.length === 0 && accepted.length >= threshold && missing.length === 0 &&
    (sources === null || sources.ok);
  return { ok, digest, context, threshold, accepted, missing, rejected, sources };
}
