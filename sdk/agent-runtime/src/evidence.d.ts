import type { Sentra } from "./index.js";

export declare const EVIDENCE_FORMAT: "zyvor-merion-evidence-v1";

export interface EvidencePayload {
  format: typeof EVIDENCE_FORMAT;
  session_id: string;
  captured_from: string;
  captured_until: string;
  source: {
    audit_export: true;
    runtime_chain_ok: true;
    global_chain_entries: number | null;
    audit_limit: number;
    receipt_limit: number;
    audit_window_saturated: boolean;
    receipt_window_saturated: boolean;
    receipts_complete: false;
  };
  cockpit: unknown;
  audit: unknown[];
  receipts: unknown[];
}

export interface EvidenceBundle {
  payload: EvidencePayload;
  integrity: { algorithm: "sha256"; digest: string };
}

export declare function collectEvidence(client: Sentra, options: {
  sessionId: string;
  exportToken: string;
  capturedAt?: () => string;
}): Promise<EvidenceBundle>;

/** Local checksum and shape only. Does not prove authenticity or completeness. */
export declare function verifyEvidence(bundle: unknown): {
  ok: boolean;
  findings: string[];
  verification: "local-checksum-and-shape-only";
};

import type { BriefOptions, BriefResult, BriefSection } from "./team.js";

export type BriefDocuments = Pick<BriefOptions, "objective" | "sources">;
export interface BriefEvidence {
  format: "sentra-brief-v1";
  objective: string;
  sections: Array<BriefSection & { sourceHash: string }>;
  digest: string;
}
export interface BriefEvidenceCheck {
  ok: boolean;
  digest: string;
  pinned: boolean;
  issues: Array<{
    source?: string;
    kind: "objective_changed" | "missing_source" | "extra_source" | "title_changed" |
      "content_changed" | "quote_moved" | "quote_missing";
  }>;
}
export declare function createBriefEvidence(result: BriefResult, config: BriefDocuments): BriefEvidence;
export declare function verifyBriefEvidence(
  bundle: unknown, config: BriefDocuments, options?: { expectedDigest?: string },
): BriefEvidenceCheck;
export declare function compareBriefEvidence(before: unknown, after: unknown): {
  objectiveChanged: boolean;
  reordered: boolean;
  added: string[];
  removed: string[];
  changed: Array<{ source: string; fields: (keyof BriefEvidence["sections"][number])[] }>;
};
export declare function renderBriefEvidence(
  bundle: BriefEvidence, config: BriefDocuments, options?: { expectedDigest?: string },
): string;

export interface BriefSignature {
  format: "sentra-brief-signature-v1";
  context: string;
  digest: string;
  publicKey: string;
  signature: string;
}

export interface BriefTrustPolicy {
  context: string;
  threshold: number;
  signers: Array<{ name: string; publicKey: string; required?: boolean }>;
}

export interface BriefSignatureCheck {
  ok: boolean;
  digest: string;
  context: string;
  threshold: number;
  accepted: string[];
  missing: string[];
  rejected: Array<{
    index: number;
    reason: "duplicate" | "untrusted" | "wrong_context" | "wrong_brief" | "invalid_signature";
  }>;
  /** Null for a signature-only review without original documents. */
  sources: BriefEvidenceCheck | null;
}

export declare function briefSignerKey(seedHex: string): string;
export declare function signBriefEvidence(
  bundle: BriefEvidence, documents: BriefDocuments,
  options: { seedHex: string; context: string; expectedDigest?: string },
): BriefSignature;
export declare function verifyBriefSignatures(
  bundle: unknown, records: readonly unknown[], policy: BriefTrustPolicy,
  options?: { documents?: BriefDocuments; expectedDigest?: string },
): BriefSignatureCheck;

export interface BriefPacket {
  format: "sentra-brief-review-v1";
  context: string;
  bundle: BriefEvidence;
  signatures: BriefSignature[];
}

export interface BriefPacketOptions {
  documents?: BriefDocuments;
  expectedDigest?: string;
}

export interface BriefPacketReport extends BriefSignatureCheck {
  state: "pending" | "signed" | "verified" | "invalid";
  /** All policy members without an accepted signature, including optional members. */
  outstanding: string[];
  /** Minimum further distinct signatures needed, or null for an invalid submission. */
  additionalNeeded: number | null;
}

export declare function createBriefPacket(
  bundle: BriefEvidence, policy: BriefTrustPolicy,
  options?: BriefPacketOptions & { signatures?: readonly BriefSignature[] },
): BriefPacket;
export declare function inspectBriefPacket(
  packet: unknown, policy: BriefTrustPolicy, options?: BriefPacketOptions,
): BriefPacketReport;
export declare function addBriefSignature(
  packet: BriefPacket, record: BriefSignature, policy: BriefTrustPolicy, options?: BriefPacketOptions,
): BriefPacket;
export declare function signBriefPacket(
  packet: BriefPacket, documents: BriefDocuments, policy: BriefTrustPolicy,
  options: { seedHex: string; expectedDigest?: string },
): BriefPacket;
export declare function mergeBriefPackets(
  packets: readonly BriefPacket[], policy: BriefTrustPolicy, options?: BriefPacketOptions,
): BriefPacket;
export declare function renderBriefPacket(
  packet: BriefPacket, documents: BriefDocuments, policy: BriefTrustPolicy,
  options?: { expectedDigest?: string },
): string;
