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
  /** Pin every agent to its full deployment SHA-256. */
  digests?: Record<string, string>;
}

export interface WorkflowReadiness {
  ready: boolean;
  pinned: boolean;
  /** Available for review only when all checks pass. */
  digests?: Record<string, string>;
  deployments: Array<{
    agent: string;
    steps: string[];
    digest?: string;
    capacity?: number;
    upperBound: number;
    errors: Array<"not_found" | "access_denied" | "unavailable" | "invalid_deployment" |
      "digest_mismatch" | "invalid_capacity" | "user_required">;
    warnings: Array<"capacity_below_bound">;
  }>;
  blocked: Array<{ step: string; causes: string[] }>;
}
export declare function preflightWorkflow(client: Fabric, source: Workflow, options?: {
  signal?: AbortSignal;
}): Promise<WorkflowReadiness>;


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
export declare function workflowStatus(checkpoint: string): { runId: string; parentRunId?: string; policyHash?: string; fundingReview?: WorkflowFundingReceipt; jobs: WorkflowJob[] };
export interface WorkflowRetryReport {
  parentRunId: string;
  runId?: string;
  /** Upper bound for newly queued sessions. */
  sessions: number;
  rows: Array<{
    id: string;
    agent: string;
    status: WorkflowJob["status"];
    action: "retry" | "reuse" | "unblock" | "retain" | "blocked";
    causes: string[];
  }>;
}
export declare function retryWorkflow(client: Fabric, source: Workflow, options: {
  checkpoint: string;
  /** Omit to preview without creating a checkpoint. */
  destination?: string;
  steps?: string[];
  policy?: WorkflowAnalysisOptions;
}): WorkflowRetryReport;
export interface WorkflowReconciliation {
  runId: string;
  ready: boolean;
  applied: boolean;
  rows: Array<{
    id: string;
    agent: string;
    status: WorkflowJob["status"];
    action: "local" | "queued" | "attach" | "confirmed" | "missing" | "conflict";
    sessionId?: string;
  }>;
}
export declare function reconcileWorkflow(client: Fabric, plan: Workflow, options: {
  checkpoint: string;
  policy?: WorkflowAnalysisOptions;
  signal?: AbortSignal;
  /** Save verified session IDs together. Defaults to read-only. */
  apply?: boolean;
}): Promise<WorkflowReconciliation>;
export declare function runWorkflow(client: Fabric, plan: Workflow, options: {
  checkpoint: string;
  policy?: WorkflowAnalysisOptions;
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

export interface MissionTask {
  id: string;
  capability: string;
  instruction: string;
  priority?: number;
  needs?: string[];
  collect?: string[];
}

export type MissionSchedule = "layered" | "ready" | "critical";

export type MissionFailure = "failed" | "expired" | "cancelled";
export type MissionBudgetReason = "incomplete_audit" | "limit_reached" | "insufficient_reserve" | "cost_overflow";
export declare class MissionBudgetError extends Error {
  constructor(reason: MissionBudgetReason);
  readonly reason: MissionBudgetReason;
}
export interface MissionSpending {
  limitMicros: number;
  reserveMicros: number;
  currency: string;
}
export interface MissionHandoff {
  taskId: string;
  origins: string[];
  review: string[];
}
export interface MissionHandoffRequest extends MissionHandoff {
  runId: string;
  agent: string;
  capability: string;
  reviewer: string;
  instruction: string;
  dependencies: Record<string, string>;
}
export type MissionStartPolicy = "prefer-warm" | "require-warm" | "cold-only";
export interface MissionReadiness {
  verifiedStart: boolean;
  ready: boolean;
  startPolicy: MissionStartPolicy;
  maximumSessions: number;
  planning: "fixed" | "dynamic";
  deployments: Array<{
    agent: string;
    role: MissionUsageRole;
    demand: number;
    digest?: string;
    version?: string;
    modelConfigured?: boolean;
    requiresUser?: boolean;
    capacity?: number;
    pool?: { ready: number; desired: number; reconciling: number; claiming: number };
    errors: string[];
    warnings: string[];
  }>;
}
export declare class MissionReadinessError extends Error {
  constructor(report: MissionReadiness);
  readonly report: MissionReadiness;
}
export declare function preflightMission(client: Fabric, source: Mission, options?: { signal?: AbortSignal }): Promise<MissionReadiness>;
export type Mission = {
  readiness?: {
    verifiedStart?: boolean;
    startPolicy?: MissionStartPolicy;
    requireModel?: boolean;
    digests?: Record<string, string>;
  };
  /** When present, omitted capability pairs cannot exchange task answers. */
  handoffs?: Array<{ from: string; to: string; action: "allow" | "review" }>;
  spend?: {
    limitMicros: number;
    reserveMicros: number;
    priceFile: {
      currency: string;
      prices: Record<string, { input_per_mtok: number; output_per_mtok: number }>;
    };
  };
  maxRetries?: number;
  failurePolicy?: "stop" | "isolate";
  schedule?: MissionSchedule;
  /** Relative task durations by capability, including reviews. */
  durations?: Record<string, number>;
  objective: string;
  reviewer: string;
  workers: Array<{ agent: string; capabilities: string[]; slots?: number }>;
  maxTasks?: number;
  maxRevisions?: number;
  maxSessions?: number;
  concurrency?: number;
  user_id?: string;
} & ({ planner: string; tasks?: never } | { tasks: MissionTask[]; planner?: never });

export interface MissionPlan {
  readiness?: MissionReadiness;
  handoffs?: MissionHandoff[];
  spend?: MissionSpending;
  maxRetries: number;
  failurePolicy: "stop" | "isolate";
  schedule: MissionSchedule;
  maximum: number;
  layers: string[][];
  tasks: Array<Required<MissionTask> & { agent: string }>;
}

export type MissionOutcome =
  | { id: string; status: "withheld" }
  | { id: string; status: "failed"; role: "worker" | "reviewer"; reason: MissionFailure; attempts: number; rounds: number }
  | { id: string; status: "accepted"; rounds: number; value: string }
  | { id: string; status: "rejected"; rounds: number; feedback: string }
  | { id: string; status: "blocked"; blockedBy: string[] };

export type MissionDecision =
  | { phase: "plan"; objective: string; reviewer: string; plan: MissionPlan }
  | { phase: "delivery"; objective: string; status: "completed" | "needs_review"; tasks: MissionOutcome[] };

export type MissionProgress = { runId: string; sessions: number; taskId: string } & (
  | { event: "starting" | "completed" | "reconnecting"; role: "planner" | "worker" | "reviewer";
      agent: string; round: number; attempt: number; sessionId?: string }
  | { event: "retrying"; role: "worker" | "reviewer"; agent: string; round: number; attempt: number }
  | { event: "failed"; role: "worker" | "reviewer"; reason: MissionFailure; round: number; attempt: number }
  | { event: "accepted" | "rejected" | "revising"; round: number }
  | { event: "blocked" | "awaiting_handoff" | "withheld" }
);

export interface MissionAnalysis {
  handoffs?: MissionHandoff[];
  spend?: MissionSpending & { parallelReservations: number; fullPlanFitsAtReserve: boolean };
  selected: MissionSchedule;
  concurrency: number;
  maximum: number;
  criticalPath: string[];
  criticalDuration: number;
  lowerBound: number;
  workers: Array<{ agent: string; slots: number; tasks: number; work: number; lowerBound: number }>;
  schedules: Array<{
    policy: MissionSchedule;
    elapsed: number;
    peak: number;
    timeline: Array<{ id: string; agent: string; start: number; end: number }>;
  }>;
}
export declare function analyzeMission(config: Mission, candidate?: MissionTask[]): MissionAnalysis;
export declare function previewMission(config: Mission, candidate?: MissionTask[]): MissionPlan;
export declare function runMission(client: Fabric, config: Mission, options: {
  checkpoint: string;
  resume?: boolean;
  approveHandoff?: (request: MissionHandoffRequest) => boolean | Promise<boolean>;
  approve: (decision: MissionDecision) => boolean | Promise<boolean>;
  onProgress?: (event: MissionProgress) => void;
  signal?: AbortSignal;
}): Promise<{
  status: "completed" | "needs_review" | "declined";
  runId: string;
  sessions: number;
  maximum: number;
  tasks: MissionOutcome[];
}>;

export type MissionTaskState = "awaiting_handoff" | "withheld" | "queued" | "working" | "reviewing" | "revising" | "retrying" | "failed" | "accepted" | "rejected" | "blocked";
export interface MissionSnapshot {
  funding?: MissionFundingRecord[];
  spend?: MissionSpending & {
    spentMicros: number;
    reservedMicros: number;
    reason: MissionBudgetReason | null;
  };
  schedule: MissionSchedule;
  runId: string;
  phase: "planning" | "plan_review" | "running" | "delivery_review" | "completed" | "needs_review" | "declined" | "interrupted" | "budget_paused" | "funded";
  updatedAt: string;
  reviewer: string;
  limit: number;
  maximum: number | null;
  remaining: number;
  revisions: number;
  retries: number;
  counts: Record<MissionTaskState, number>;
  tasks: Array<{
    id: string; agent: string; capability: string; layer: number; needs: string[];
    origins?: string[]; review?: string[];
    collect: string[]; blockedBy: string[]; rounds: number; status: MissionTaskState;
  }>;
  sessions: Array<{
    role: "planner" | "worker" | "reviewer"; taskId: string; round: number; attempt: number;
    agent: string; status: "starting" | "running" | "completed" | MissionFailure; sessionId: string | null;
  }>;
}
export declare function missionSnapshot(checkpoint: string): MissionSnapshot;
export declare function renderMissionDashboard(checkpoint: string): string;

export type MissionUsageRole = "planner" | "worker" | "reviewer";
export interface MissionUsageGroup {
  sessions: number;
  partial: boolean;
  usage: BriefUsageCounters;
}
export interface MissionUsageReport extends Pick<BriefUsageReport,
  "runId" | "currency" | "partial" | "totals" | "models" | "budget"> {
  settled: boolean;
  initial: BriefUsageCounters;
  revisions: BriefUsageCounters;
  retries: BriefUsageCounters;
  tasks: Array<MissionUsageGroup & { taskId: string }>;
  deployments: Array<MissionUsageGroup & { agent: string }>;
  roles: Array<{ role: MissionUsageRole; usage: BriefUsageCounters }>;
  sessions: Array<{
    role: MissionUsageRole;
    sessionId?: string;
    taskId: string | null;
    agent: string;
    round: number;
    attempt: number;
    category: "initial" | "revision" | "retry";
    status?: string;
    usage: BriefUsageCounters;
    issues: Array<BriefUsageReport["sessions"][number]["issues"][number] | "legacy_input_unverified">;
  }>;
}
export declare function missionUsage(client: Fabric, config: Mission, settings: {
  checkpoint: string;
  priceFile?: { currency?: string; prices?: Record<string, { input_per_mtok: number; output_per_mtok: number }> };
  budget?: number;
  signal?: AbortSignal;
}): Promise<MissionUsageReport>;

export interface MissionFundingRecord {
  fromMicros: number;
  toMicros: number;
  spentMicros: number;
  sessions: number;
  approvedAt: string;
}
export interface MissionFundingProposal extends Omit<MissionFundingRecord, "approvedAt"> {
  runId: string;
  currency: string;
  increaseMicros: number;
  reserveMicros: number;
  minimumMicros: number;
  availableReservations: number;
  shortfallMicros: number;
}
export declare function reviewMissionFunding(
  client: Fabric, current: Mission, proposed: Mission, options: {
    checkpoint: string;
    signal?: AbortSignal;
    /** Omit for a read-only preview. Only literal true commits the increase. */
    approve?: (proposal: MissionFundingProposal) => boolean | Promise<boolean>;
  },
): Promise<MissionFundingProposal & { status: "preview" | "declined" | "approved" }>;

export type FleetMetric = "incomplete" | "stale" | "waiting" | "blocked" | "failed" | "rejected" |
  "withheld" | "retries" | "revisions" | "paused" | "overBudget";
export interface FleetOptions {
  /** Unix time in milliseconds, defaults to Date.now(). */
  now?: number;
  staleAfterMs?: number;
  thresholds?: Partial<Record<FleetMetric, number>>;
}
export interface MissionFleetReport {
  generatedAt: string;
  staleAfterMs: number;
  totals: Record<FleetMetric | "missions" | "completed" | "tasks" | "accepted" | "sessions" | "unguarded", number>;
  violations: Array<{ metric: FleetMetric; actual: number; maximum: number }>;
  missions: Array<Pick<MissionSnapshot, "runId" | "phase" | "updatedAt" | "spend" | "retries" | "revisions" | "remaining"> & {
    ageMs: number;
    flags: string[];
    pendingHandoffs: string[];
    blockers: Array<{ taskId: string; cause: "failed" | "rejected" | "withheld"; blocked: string[] }>;
    tasks: number;
    accepted: number;
    sessions: number;
  }>;
  currencies: Array<{
    currency: string; missions: number; spentMicros: number; reservedMicros: number; limitMicros: number;
  }>;
  deployments: Array<{
    agent: string; role: MissionUsageRole; sessions: number; retries: number; completed: number;
    failed: number; expired: number; cancelled: number; unresolved: number;
  }>;
}
export declare function missionFleet(checkpoints: string[], options?: FleetOptions): MissionFleetReport;
export declare function renderMissionFleet(checkpoints: string[], options?: FleetOptions): string;

export interface MissionFleetBaseline {
  version: 1;
  generatedAt: string;
  staleAfterMs: number;
  hash: string;
  runs: Array<Pick<MissionSnapshot, "runId" | "phase" | "updatedAt" | "retries" | "revisions"> & {
    sessions: number;
    signals: string[];
    currency?: string;
    spentMicros?: number;
  }>;
}
export type FleetChangeMetric = "missing" | "added" | "newlyFlagged" | "newStale" | "newWaiting" |
  "newBlocked" | "newFailed" | "newRejected" | "newWithheld" | "newPaused" | "newOverBudget" |
  "newRetries" | "newRevisions";
export interface MissionFleetChanges {
  baselineHash: string;
  currentHash: string;
  elapsedMs: number;
  totals: Record<FleetChangeMetric | "matched" | "recovered" | "completed", number>;
  changes: Array<{
    runId: string;
    kind: "added" | "missing" | "changed";
    from: MissionSnapshot["phase"] | null;
    to: MissionSnapshot["phase"] | null;
    opened: string[];
    cleared: string[];
    delta?: {
      sessions: number;
      retries: number;
      revisions: number;
      currency?: string;
      spentMicros?: number;
      spendUnavailable?: boolean;
    };
  }>;
  violations: Array<{ metric: FleetChangeMetric; actual: number; maximum: number }>;
  spending: Array<{ currency: string; spentMicros: number }>;
}
export declare function captureMissionFleet(
  checkpoints: string[], options?: Pick<FleetOptions, "now" | "staleAfterMs">,
): MissionFleetBaseline;
export declare function compareMissionFleet(
  baseline: MissionFleetBaseline, current: MissionFleetBaseline,
  options?: { expectedHash?: string; maxAgeMs?: number; maxCurrentAgeMs?: number; thresholds?: Partial<Record<FleetChangeMetric, number>> },
): MissionFleetChanges;

export declare class WorkflowPolicyError extends Error {
  constructor(report: WorkflowAnalysis);
  readonly report: WorkflowAnalysis;
}
export interface WorkflowAnalysisOptions {
  maxActive?: number;
  requireSameUser?: boolean;
  /** Positive integer time units per step ID. Omitted steps take one unit. */
  durations?: Record<string, number>;
  maxElapsed?: number;
  maxPeak?: number;
  requirePins?: boolean;
  /** Directed source and destination agent pairs, including indirect flows. */
  allowTransfers?: [string, string][];
}
export interface WorkflowAnalysis {
  policyHash: string;
  concurrency: number;
  passed: boolean;
  pinned: boolean;
  work: number;
  lowerBound: number;
  criticalPath: string[];
  criticalDuration: number;
  elapsed: number;
  peak: number;
  agents: Array<{ agent: string; slots: number; work: number; peak: number; wait: number }>;
  timeline: Array<{ id: string; agent: string; ready: number; start: number; end: number; wait: number }>;
  transfers: Array<{ source: string; target: string; from: string; to: string; direct: boolean; allowed: boolean }>;
  violations: Array<
    | { kind: "unpinned" }
    | { kind: "elapsed" | "peak"; limit: number; actual: number }
    | { kind: "transfer" | "user_boundary"; source: string; target: string }
  >;
}
export declare function analyzeWorkflow(source: Workflow, options?: WorkflowAnalysisOptions): WorkflowAnalysis;

export type WorkflowHistoryMetric = "sessions" | "retries" | "unconfirmed" | "branches" | "overlaps";
export interface WorkflowHistoryCounts {
  sessions: number;
  retries: number;
  recovered: number;
  failed: number;
  unconfirmed: number;
  reused: number;
}
export interface WorkflowHistoryReport {
  rootRunId: string;
  guarded: boolean;
  passed: boolean;
  totals: WorkflowHistoryCounts & { branches: number; overlaps: number };
  runs: Array<WorkflowHistoryCounts & {
    runId: string; parentRunId: string | null; leaf: boolean;
    completed: number; pending: number; skipped: number; retained: number;
  }>;
  agents: Array<WorkflowHistoryCounts & { agent: string }>;
  overlaps: Array<{ parentRunId: string; step: string; runs: string[] }>;
  violations: Array<{ metric: WorkflowHistoryMetric; actual: number; maximum: number }>;
}
export declare function workflowHistory(paths: string[],
  limits?: Partial<Record<WorkflowHistoryMetric, number>>): WorkflowHistoryReport;

export interface WorkflowUsageReport {
  rootRunId: string;
  settled: boolean;
  partial: boolean;
  currency: string;
  totals: BriefUsageCounters;
  /** Already included in totals. */
  retries: BriefUsageCounters;
  agents: Array<MissionUsageGroup & { agent: string }>;
  runs: Array<MissionUsageGroup & { runId: string }>;
  steps: Array<MissionUsageGroup & { step: string }>;
  models: BriefUsageReport["models"];
  budget?: BriefUsageReport["budget"];
  sessions: Array<{
    runId: string;
    agent: string;
    step: string;
    retry: boolean;
    status?: string;
    usage: BriefUsageCounters;
    issues: BriefUsageReport["sessions"][number]["issues"];
  }>;
}
export declare function workflowUsage(client: Fabric, plan: Workflow, options: {
  checkpoints: string[];
  policy?: WorkflowAnalysisOptions;
  priceFile?: { currency?: string; prices?: Record<string, { input_per_mtok: number; output_per_mtok: number }> };
  budget?: number;
  signal?: AbortSignal;
}): Promise<WorkflowUsageReport>;

export interface WorkflowFundingReceipt {
  reviewHash: string;
  currency: string;
  spentMicros: number;
  reservedMicros: number;
  limitMicros: number;
}
export interface WorkflowRetryFunding extends WorkflowRetryReport {
  reviewHash: string;
  agentBudgets: Array<{
    agent: string; spentMicros: number | null; reservedMicros: number;
    projectedMicros: number | null; remainingMicros: number | null; limitMicros: number;
  }>;
  status: "preview" | "blocked" | "prepared";
  currency: string;
  limitMicros: number;
  reservedMicros: number;
  spentMicros: number | null;
  projectedMicros: number | null;
  remainingMicros: number | null;
  agents: Array<{ agent: string; sessions: number; reservedMicros: number }>;
  reasons: Array<"agent_limit" | "review_changed" | "no_work" | "unsettled" | "incomplete_audit" | "cost_overflow" | "insufficient_reserve">;
}
export declare function fundWorkflowRetry(client: Fabric, plan: Workflow, options: {
  checkpoint: string;
  history?: string[];
  expectedReviewHash?: string;
  destination?: string;
  policy?: WorkflowAnalysisOptions;
  steps?: string[];
  signal?: AbortSignal;
  spend: {
    limitMicros: number;
    reserveMicros: number;
    agents?: Record<string, number>;
    agentLimitsMicros?: Record<string, number>;
    priceFile: { currency: string; prices: Record<string, { input_per_mtok: number; output_per_mtok: number }> };
  };
}): Promise<WorkflowRetryFunding>;

export interface WorkflowSettlementTotals {
  reservedMicros: number;
  previousMicros: number | null;
  limitMicros: number | null;
  knownMicros: number;
  actualMicros: number | null;
  varianceMicros: number | null;
  remainingMicros: number | null;
  overReserve: boolean;
  overLimit: boolean;
}
export interface WorkflowSettlement {
  runId: string;
  reviewHash: string;
  currency: string;
  complete: boolean;
  passed: boolean;
  totals: WorkflowSettlementTotals;
  agents: Array<WorkflowSettlementTotals & { agent: string }>;
  steps: Array<{
    id: string; agent: string; status: WorkflowJob["status"];
    reservedMicros: number; actualMicros: number | null;
    issues: Array<BriefUsageReport["sessions"][number]["issues"][number] |
      "queued" | "pending_replay" | "incomplete_audit" | "cost_overflow">;
  }>;
}
export declare function settleWorkflowRetry(client: Fabric, plan: Workflow, options: {
  checkpoint: string;
  policy?: WorkflowAnalysisOptions;
  priceFile: { currency: string; prices: Record<string, { input_per_mtok: number; output_per_mtok: number }> };
  signal?: AbortSignal;
}): Promise<WorkflowSettlement>;

export type WorkflowChangeMetric = "added" | "removed" | "modified" | "affected" |
  "lostPins" | "changedPins" | "newTransfers" | "newUserBoundaries" | "extraElapsed" | "extraPeak";
export interface WorkflowDiffOptions {
  durations?: Record<string, number>;
  limits?: Partial<Record<WorkflowChangeMetric, number>>;
}
export interface WorkflowTransferChange {
  source: string;
  target: string;
  from: string;
  to: string;
  direct: boolean;
}
export type WorkflowScheduleSummary = Pick<WorkflowAnalysis,
  "elapsed" | "peak" | "work" | "criticalPath" | "criticalDuration" | "concurrency">;
export interface WorkflowDiff {
  passed: boolean;
  totals: Record<WorkflowChangeMetric, number>;
  violations: Array<{ metric: WorkflowChangeMetric; actual: number; maximum: number }>;
  added: string[];
  removed: string[];
  modified: Array<{ id: string; fields: string[] }>;
  affected: Array<{ id: string; causes: string[] }>;
  before: WorkflowScheduleSummary;
  after: WorkflowScheduleSummary;
  pinnedBefore: boolean;
  pinnedAfter: boolean;
  pins: Array<{ agent: string; change: "lost" | "added" | "changed" }>;
  capacities: Array<{ agent: string; from: number | null; to: number | null }>;
  newTransfers: WorkflowTransferChange[];
  removedTransfers: WorkflowTransferChange[];
  newUserBoundaries: Array<{ source: string; target: string }>;
  clearedUserBoundaries: Array<{ source: string; target: string }>;
}
export declare function compareWorkflows(baseline: Workflow, candidate: Workflow,
  options?: WorkflowDiffOptions): WorkflowDiff;
