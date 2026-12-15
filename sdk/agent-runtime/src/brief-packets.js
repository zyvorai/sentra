// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { renderBriefEvidence } from "./brief-evidence.js";
import { briefSignerKey, signBriefEvidence, verifyBriefSignatures } from "./brief-signatures.js";

const format = "sentra-brief-review-v1";
const fields = ["format", "context", "bundle", "signatures"];

// Packets transport evidence, never a trust policy, private key or cached approval verdict.
function unpack(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).length !== fields.length || !fields.every(key => Object.hasOwn(value, key)) ||
      value.format !== format || !Array.isArray(value.signatures) || value.signatures.length > 32) {
    throw new TypeError("invalid brief review packet");
  }
  return value;
}

export function inspectBriefPacket(packet, policy, options = {}) {
  const { context, bundle, signatures } = unpack(packet);
  if (context !== policy.context) throw new Error("unexpected packet context");
  const check = verifyBriefSignatures(bundle, signatures, policy, options);
  const accepted = new Set(check.accepted);
  const outstanding = policy.signers.filter(s => !accepted.has(s.name)).map(s => s.name);
  const invalid = check.rejected.length > 0 || check.sources?.ok === false;
  const state = invalid ? "invalid" : !check.ok ? "pending" : check.sources ? "verified" : "signed";
  return {
    ...check, state, outstanding,
    // Every missing mandatory signer can also contribute toward the threshold.
    additionalNeeded: invalid ? null : Math.max(check.missing.length, check.threshold - accepted.size, 0),
  };
}

function ensureUsable(packet, policy, options) {
  const report = inspectBriefPacket(packet, policy, options);
  if (report.state === "invalid") throw new Error("packet contains rejected signatures or changed sources");
  return report;
}

function sortedPacket(bundle, context, records) {
  const signatures = [...records].sort((a, b) => a.publicKey < b.publicKey ? -1 : a.publicKey > b.publicKey ? 1 : 0);
  return structuredClone({ format, context, bundle, signatures });
}

export function createBriefPacket(bundle, policy, { signatures = [], ...options } = {}) {
  const packet = { format, context: policy.context, bundle, signatures };
  ensureUsable(packet, policy, options);
  return sortedPacket(bundle, packet.context, signatures);
}

// Validate the entire incoming set before deduplication. A corrupt second copy
// must never disappear behind an already accepted key.
function combine(packet, incoming) {
  const byKey = new Map(packet.signatures.map(record => [record.publicKey, record]));
  for (const record of incoming) {
    const old = byKey.get(record.publicKey);
    if (old && old.signature !== record.signature) throw new Error("conflicting signature for key");
    byKey.set(record.publicKey, record);
  }
  return sortedPacket(packet.bundle, packet.context, byKey.values());
}

export function addBriefSignature(packet, record, policy, options = {}) {
  const { digest } = ensureUsable(packet, policy, options);
  const check = verifyBriefSignatures(packet.bundle, [record], policy, { expectedDigest: digest });
  if (check.rejected.length) throw new Error("detached signature rejected");
  return combine(packet, [record]);
}

export function signBriefPacket(packet, documents, policy, { seedHex, expectedDigest }) {
  const report = ensureUsable(packet, policy, { documents, expectedDigest });
  if (!report.sources?.ok) throw new Error("original documents required");
  const publicKey = briefSignerKey(seedHex);
  if (!policy.signers.some(s => s.publicKey === publicKey)) throw new Error("signing key outside local policy");
  const record = signBriefEvidence(packet.bundle, documents, {
    seedHex, context: policy.context, expectedDigest: report.digest,
  });
  return combine(packet, [record]);
}

export function mergeBriefPackets(packets, policy, options = {}) {
  if (!Array.isArray(packets) || packets.length < 2 || packets.length > 32) {
    throw new TypeError("expected two to 32 review packets");
  }
  const [first, ...rest] = packets;
  const { digest } = ensureUsable(first, policy, options);
  const incoming = [];
  for (const packet of rest) {
    ensureUsable(packet, policy, { expectedDigest: digest });
    incoming.push(...packet.signatures);
  }
  return combine(first, incoming);
}

export function renderBriefPacket(packet, documents, policy, { expectedDigest } = {}) {
  const report = inspectBriefPacket(packet, policy, { documents, expectedDigest });
  if (report.state !== "verified") throw new Error("packet requires all review and source checks");
  return renderBriefEvidence(packet.bundle, documents, { expectedDigest: report.digest });
}
