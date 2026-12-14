// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import type { CreateSessionRequest, Fabric } from "./index.js";

export interface TeamStep extends CreateSessionRequest {
  id: string;
  needs?: string[];
  mapInput?: (values: Record<string, unknown>) => unknown;
}

export type TeamResult =
  | { id: string; status: "completed"; sessionId: string; value: unknown }
  | { id: string; status: "failed"; sessionId?: string; error: unknown }
  | { id: string; status: "skipped"; blockedBy: string[] };

export declare function runTeam(
  client: Fabric,
  steps: TeamStep[],
  options?: { concurrency?: number },
): Promise<TeamResult[]>;

export type BriefRole = "planner" | "worker" | "reviewer" | "verifier" | "supervisor";
export interface BriefSource {
  id: string;
  title: string;
  text: string;
}
export interface BriefSection {
  source: string;
  title: string;
  claim: string;
  quote: string;
  /** Half-open UTF-16 offsets in the supplied source text. */
  start: number;
  end: number;
}
export interface BriefAttempt {
  sessionId: string;
  status: "failed" | "expired";
}
export interface BriefWorkerInspection {
  source?: string;
  sessionId?: string;
  status: string;
  eligibility: "eligible" | "retained" | "unconfirmed" | "resume_only" | "exhausted";
  attempt: number;
  history: BriefAttempt[];
}
export type BriefApproval =
  | { phase: "plan"; retries?: BriefWorkerInspection[]; objective: string; sources: Pick<BriefSource, "id" | "title">[];
      tasks: { source: string; question: string }[]; agents: Record<BriefRole, string> }
  | { phase: "delivery"; objective: string; sections: BriefSection[] };
export interface BriefOptions {
  objective: string;
  sources: BriefSource[];
  approve: (request: BriefApproval) => boolean | Promise<boolean>;
  agents?: Partial<Record<BriefRole, string>>;
  concurrency?: number;
  user_id?: string;
}
export interface BriefSession {
  role: BriefRole;
  source?: string;
  sessionId: string;
}
export type BriefResult = { sessions: BriefSession[] } & (
  | { status: "declined"; phase: "plan" | "delivery" }
  | { status: "worker_failed"; failures: string[] }
  | { status: "review_failed"; reason: string }
  | { status: "completed"; objective: string; sections: BriefSection[] }
);
export declare class BriefError extends Error {
  constructor(sessions: BriefSession[], cause: unknown);
  sessions: BriefSession[];
}
export declare function runBrief(client: Fabric, options: BriefOptions): Promise<BriefResult>;
