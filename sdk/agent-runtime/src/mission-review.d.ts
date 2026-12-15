// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import type { runMission } from "./workflow.js";

export type DecisionOutcome = "approved" | "declined" | "cancelled" | "error";
export interface DecisionRecord {
  sequence: number;
  invocation: string;
  operator: string;
  phase: "plan" | "delivery" | "handoff";
  taskId: string | null;
  outcome: DecisionOutcome;
  requestedAt: string;
  decidedAt: string;
  requestDigest: string;
  previous: string | null;
  hash: string;
}
export interface DecisionJournal {
  version: 1;
  runId: string;
  entries: DecisionRecord[];
  head: string;
  counts: Record<DecisionOutcome, number>;
  invocations: number;
}
export declare function readMissionDecisions(checkpoint: string, options?: { expectedHead?: string }): DecisionJournal;
export declare function runReviewedMission(
  client: Parameters<typeof runMission>[0], source: Parameters<typeof runMission>[1],
  options: Parameters<typeof runMission>[2] & { operator: string; expectedHead?: string },
): ReturnType<typeof runMission>;
export declare function summarizeMissionDecisions(checkpoints: string[]): {
  missions: Array<Pick<DecisionJournal, "runId" | "head" | "counts" | "invocations"> & { decisions: number }>;
  operators: Array<{ operator: string } & Record<DecisionOutcome, number>>;
};
