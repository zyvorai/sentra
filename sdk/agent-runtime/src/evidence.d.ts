import type { Fabric } from "./index.js";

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

export declare function collectEvidence(client: Fabric, options: {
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
