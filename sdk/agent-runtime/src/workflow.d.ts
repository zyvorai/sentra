// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import type { CreateSessionRequest, Fabric } from "./index.js";

export interface WorkflowStep extends Omit<CreateSessionRequest, "request_id"> {
  id: string;
  priority?: number;
  needs?: string[];
  /** Forward only these direct dependencies in input.results. */
  collect?: string[];
}

export interface Workflow {
  steps: WorkflowStep[];
  concurrency?: number;
  agentLimits?: Record<string, number>;
}

export interface WorkflowJob {
  id: string;
  agent: string;
  status: "queued" | "starting" | "running" | "completed" | "failed" | "expired" | "cancelled" | "skipped";
  sessionId?: string;
  blockedBy?: string[];
}

export declare function validateWorkflow(plan: Workflow): {
  steps: number;
  concurrency: number;
  agentLimits: Record<string, number>;
  layers: string[][];
};
export declare function workflowStatus(checkpoint: string): { runId: string; jobs: WorkflowJob[] };
export declare function runWorkflow(client: Fabric, plan: Workflow, options: {
  checkpoint: string;
  resume?: boolean;
  signal?: AbortSignal;
}): Promise<{ runId: string; jobs: Array<WorkflowJob & { value?: unknown }> }>;

export declare function briefStatus(checkpoint: string): {
  runId: string;
  sessions: Array<{ agent: string; status: "starting" | "running" | "completed"; sessionId?: string; history: import("./team.js").BriefAttempt[] }>;
};
export declare function runCheckpointedBrief(
  client: Fabric, options: import("./team.js").BriefOptions,
  recovery: { checkpoint: string; resume?: boolean; signal?: AbortSignal; retryWorkers?: string[] },
): Promise<import("./team.js").BriefResult>;

export declare function inspectBriefWorkers(
  client: Fabric, options: Omit<import("./team.js").BriefOptions, "approve">,
  recovery: { checkpoint: string; signal?: AbortSignal },
): Promise<import("./team.js").BriefWorkerInspection[]>;

export interface BriefUsageCounters {
  /** Performed calls only. */
  calls: number;
  failed: number;
  cacheHits: number;
  failovers: number;
  refusals: number;
  promptTokens: number;
  completionTokens: number;
  missingUsage: number;
  missingPrice: number;
  knownCost: number;
}
export interface BriefUsageReport {
  runId: string;
  currency: string;
  partial: boolean;
  totals: BriefUsageCounters;
  /** All worker attempts after the first, already included in totals. */
  replacements: BriefUsageCounters;
  roles: Array<{ role: import("./team.js").BriefRole; usage: BriefUsageCounters }>;
  models: Array<{ model: string | null; usage: BriefUsageCounters }>;
  sessions: Array<{
    role: import("./team.js").BriefRole;
    sessionId?: string;
    attempt: number;
    previous: boolean;
    status?: string;
    usage: BriefUsageCounters;
    issues: Array<"unconfirmed" | "unavailable" | "active" | "empty_audit" |
      "window_limit" | "missing_tokens" | "missing_price">;
  }>;
  budget?: { limit: number; state: "reached" | "unknown" | "below"; remaining: number | null };
}
export declare function briefUsage(
  client: Fabric, options: Omit<import("./team.js").BriefOptions, "approve">,
  settings: {
    checkpoint: string;
    priceFile?: { currency?: string; prices?: Record<string, { input_per_mtok: number; output_per_mtok: number }> };
    budget?: number;
    signal?: AbortSignal;
  },
): Promise<BriefUsageReport>;
