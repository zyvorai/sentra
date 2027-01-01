// Copyright 2027 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

/**
 * Client for sentrad's agent gateway (`/api/agent/*`): goals, threads, memory, schedules, tool servers
 * and usage. The server decides what each role may do and stamps the caller as the owner, so nothing
 * here passes a user id for a normal user.
 */
import { apiDelete, apiFetch, apiGet, apiPost, apiPut } from './client'
import { parseJsonResponse } from '../utils/parseJsonResponse'
import type { Alert, AlertRule } from '../lib/alertRules'
import type { A2aRemote } from '../lib/a2aRemotes'
import type { CreatedWebhook, Webhook } from '../lib/emailTriggers'

const BASE = '/api/agent'

/** `agentPath('goals', id, 'plan')` -> `/api/agent/goals/<id>/plan`, each part encoded so it stays one segment. */
export function agentPath(...parts: (string | undefined)[]): string {
  return [BASE, ...parts.filter((p): p is string => !!p).map(encodeURIComponent)].join('/')
}

export interface GoalStep {
  input?: unknown
  detail?: string | null
  requires_approval?: boolean
  approval_reason?: string | null
  session_id?: string | null
  attempts?: number
  next_attempt_at?: string | null
  last_error?: string | null
  blocked_on?: string | null
  id?: string
  title: string
  status?: string
}

export interface Goal {
  proposed_plan?: { steps: GoalStep[]; session_id: string; proposed_at: string; tainted?: boolean } | null
  planning_session_id?: string | null
  max_attempts?: number
  id: string
  title: string
  description: string
  agent: string
  user_id?: string
  session_id?: string
  status: string
  plan: GoalStep[]
  autorun: boolean
  created_at?: string
  updated_at?: string
}

export interface Thread {
  id: string
  agent?: string
  user_id: string
  title?: string
  created_at?: string
  updated_at?: string
  message_count?: number
  /** The run currently serving the thread, if any. */
  session_id?: string | null
}

export interface ThreadMessage {
  thread_id?: string
  id: string
  seq: number
  role: 'user' | 'assistant' | 'system'
  text: string
  created_at?: string
  session_id?: string | null
}

export type MemoryKind = 'note' | 'fact' | 'preference'

export interface MemoryEntry {
  kind?: MemoryKind
  origin?: 'user' | 'agent'
  source?: { session_id?: string | null; thread_id?: string | null; message_id?: string | null }
  updated_at?: string
  pinned?: boolean
  expires_at?: string | null
  tainted?: boolean
  id: string
  text: string
  status?: string
  created_at?: string
}

export interface MemoryView {
  proposals?: MemoryEntry[]
  enabled: boolean
  items?: MemoryEntry[]
  entries?: MemoryEntry[]
}

export interface ScheduleBounds {
  max_runs?: number | null
  max_cost?: number | null
  max_duration_secs?: number | null
  max_no_progress?: number | null
}

export interface Schedule {
  started_at?: string
  active_session_id?: string | null
  bounds?: ScheduleBounds
  runs?: number
  accumulated_cost?: number
  stopped_reason?: string | null
  consecutive_no_progress?: number
  id: string
  agent: string
  cron: string
  user_id?: string | null
  next_run_at?: string
  enabled?: boolean
}

/** A tool server agents reach through the broker. The secret itself is never returned, only its name. */
export interface ToolServer {
  name: string
  url: string
  credential?: string | null
  /** Tool names a call may use. Empty means none can be called. */
  tools: string[]
  max_calls_per_minute?: number | null
  /** Over all of one agent's sessions. */
  max_calls_per_minute_per_agent?: number | null
  /** Which agents may use the server, by reach. Empty or absent means any. */
  allowed_reach?: ('sealed' | 'scoped' | 'wide')[]
  /** Per-tool rules on top of `tools`. */
  rules?: ToolRule[]
  /** When true the rules only record what they would have refused. */
  dry_run?: boolean
  /** Hold back a tool whose definition looks planted or changed after approval, until an admin approves it. */
  pin_tools?: boolean
}

/** One tool a server listed, with what the definition scan and the approved hash say about it. */
export interface ToolPin {
  tool: string
  status: 'approved' | 'changed' | 'flagged'
  blocked: boolean
  findings: string[]
  approved: string | null
  seen: string
}

export type ToolRuleAction = 'deny' | 'require_justification' | 'require_approval'
/** One condition of a rule: an argument test, a history test or a taint test. Edited through the API. */
export interface ToolCondition {
  arg?: string
  op?: string
  value?: unknown
  called?: string
  server?: string
  at_least?: number
  tainted?: boolean
}
export interface ToolRule {
  /** A tool name, or a prefix ending in `*`. */
  tool: string
  action: ToolRuleAction
  /** All must hold for the rule to apply. */
  when?: ToolCondition[]
}
export interface DryRunReport {
  server: string
  would_have_blocked: number
  by_tool: Record<string, number>
  items: { at: string; session_id?: string | null; tool?: string | null; would?: string | null }[]
}

export interface UsageView {
  usage: Record<string, unknown>
  limits: { max_runs_per_day?: number; max_artifacts?: number; max_model_calls_per_day?: number }
}

// Goals
export const listGoals = () => apiGet<{ items: Goal[] }>(agentPath('goals'))
export const getGoal = (id: string) => apiGet<Goal>(agentPath('goals', id))
export const createGoal = (body: { title: string; description?: string; agent: string } | import('../lib/goalBuilder').PlanRequest) =>
  apiPost<Goal>(agentPath('goals'), body)
export const planGoal = (id: string, planner?: string) => apiPost<{ goal_id: string; session_id: string }>(agentPath('goals', id, 'plan'), planner ? { planner } : {})
export const acceptGoalPlan = (id: string, confirmed = false) =>
  apiPost<Goal>(agentPath('goals', id, 'plan', 'accept'), { confirm_tainted: confirmed })
export const rejectGoalPlan = (id: string) => apiPost<Goal>(agentPath('goals', id, 'plan', 'reject'))
export const advanceGoal = (id: string, step: { step_id: string; status: string }) => apiPost<Goal>(agentPath('goals', id, 'advance'), step)
export async function patchGoal(id: string, body: { status?: string; autorun?: boolean; max_attempts?: number }): Promise<Goal> {
  const res = await apiFetch(agentPath('goals', id), {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!res.ok) throw new Error(`goal update failed (${res.status})`)
  return parseJsonResponse<Goal>(res)
}

// Threads
export const listThreads = () => apiGet<{ items: Thread[] }>(agentPath('threads'))
export const threadMessages = (id: string, page?: { after: number; limit: number }, signal?: AbortSignal) => {
  const query = page ? '?after=' + page.after + '&limit=' + page.limit : ''
  return apiGet<{ items: ThreadMessage[] }>(agentPath('threads', id, 'messages') + query, signal)
}
export const deleteThread = (id: string) => apiDelete(agentPath('threads', id))

// Knowledge graph: the caller's own notes, linked with [[Title]]
export interface KnowledgeNote {
  title: string
  body: string
  tags: string[]
  created_at: string
  updated_at: string
}
export interface KnowledgeSummary {
  title: string
  tags: string[]
  updated_at: string
  links_out: number
  links_in: number
}
export interface KnowledgeGraph {
  nodes: { title: string; exists: boolean }[]
  edges: { from: string; to: string }[]
  truncated: boolean
  /** Whole-graph answers only: notes with no links in or out. */
  orphans?: string[]
}
export const listKnowledge = () => apiGet<{ items: KnowledgeSummary[] }>(agentPath('knowledge', 'notes'))
export const getKnowledgeNote = (title: string) =>
  apiGet<{ note: KnowledgeNote; links: { title: string; exists: boolean }[]; backlinks: string[] }>(
    agentPath('knowledge', 'note') + '?title=' + encodeURIComponent(title),
  )
export const putKnowledgeNote = (title: string, body: string, tags: string[] = []) =>
  apiPut<KnowledgeNote>(agentPath('knowledge', 'note'), { title, body, tags })
export const deleteKnowledgeNote = (title: string) =>
  apiDelete(agentPath('knowledge', 'note') + '?title=' + encodeURIComponent(title))
export const knowledgeGraph = (title?: string, depth = 1) =>
  apiGet<KnowledgeGraph>(
    agentPath('knowledge', 'graph') + (title ? '?title=' + encodeURIComponent(title) + '&depth=' + depth : ''),
  )
export const searchKnowledge = (q: string) =>
  apiGet<{ items: { title: string; tags: string[]; snippet: string }[] }>(
    agentPath('knowledge', 'search') + '?q=' + encodeURIComponent(q),
  )

// Memory
export const getMemory = () => apiGet<MemoryView>(agentPath('memory'))
export interface MemoryPatch {
  text?: string
  pinned?: boolean
  expires_in_days?: number | null
}
export interface MemoryDraft {
  text: string
  kind: MemoryKind
  pinned: boolean
  expires_in_days?: number
}
export const createMemory = (body: MemoryDraft) => apiPost<MemoryEntry>(agentPath('memory'), body)
export const saveKnowledgeNote = (text: string, pinned: boolean, days: number) =>
  apiPost<MemoryEntry>(agentPath("memory"), { text, kind: "note", pinned, expires_in_days: days })
export const setMemoryEnabled = (enabled: boolean) => apiPut<MemoryView>(agentPath('memory', 'settings'), { enabled })
export const acceptMemory = (id: string) => apiPost<MemoryView>(agentPath('memory', id, 'accept'))
export const rejectMemory = (id: string) => apiPost<MemoryView>(agentPath('memory', id, 'reject'))
export const deleteMemoryEntry = (id: string) => apiDelete(agentPath('memory', id))

/** One change to the caller's memory. An edited entry carries its text before and after; a removed one carries none. */
export interface MemoryChange {
  seq: number
  at: string
  op: string
  item_id?: string | null
  before?: MemoryEntry | null
  after?: MemoryEntry | null
  enabled?: boolean | null
  /** The entry was removed, so this change holds no text. */
  redacted: boolean
}
export const getMemoryHistory = () => apiGet<{ items: MemoryChange[] }>(agentPath('memory', 'history'))
/** Undoes one change; fails with 409 if the entry changed since, or if the change was a removal (those are final). */
export const undoMemoryChange = (seq: number) =>
  apiPost<{ undone: string; memory: MemoryView }>(agentPath('memory', 'history', String(seq), 'undo'))
export const clearMemoryHistory = () => apiDelete(agentPath('memory', 'history'))

// Projects: a named group of agents with an owner and a shared tool-call budget (changing one needs an admin)
export interface ProjectBudget {
  max_tool_calls: number
  resets?: 'never' | 'daily'
}
export interface ProjectMember {
  user_id: string
  role: 'member' | 'approver'
}
export interface ProjectSpec {
  name: string
  description?: string
  owner: string
  agents: string[]
  /** One of `agents`: the one that looks after the project. A label, with no extra power. */
  steward?: string | null
  budget?: ProjectBudget | null
  /** These four stay as they are when left out. */
  members?: ProjectMember[]
  preferred_models?: string[]
  branch_strategy?: string
  /** Tools sessions may call through the tool gateway, as `server` or `server/tool`; null is no limit. */
  allowed_tools?: string[] | null
}
export interface Project extends ProjectSpec {
  id: string
  description: string
  used_tool_calls: number
  /** Null when the project has no budget. */
  remaining_tool_calls: number | null
  window_start: string
  created_at: string
  updated_at: string
}
export const listProjects = () => apiGet<{ items: Project[] }>(agentPath('projects'))
export const getProject = (id: string) => apiGet<Project>(agentPath('projects', id))
export const createProject = (spec: ProjectSpec) => apiPost<Project>(agentPath('projects'), spec)
export const replaceProject = (id: string, spec: ProjectSpec) => apiPut<Project>(agentPath('projects', id), spec)
export const deleteProject = (id: string) => apiDelete(agentPath('projects', id))

// A project's rules, memory and runs (#796). Admins use `projects/...`; `mine` uses `my/projects/...`, where the runtime
// checks the caller's own membership and role. Notes reach the project's sessions as information, never as rules.
export type NoteKind = 'decision' | 'fact' | 'note'
export interface ProjectNote {
  id: string
  key: string
  kind: NoteKind
  text: string
  session_id?: string | null
  agent?: string | null
  user_id?: string | null
  /** Proposed by a session that had read untrusted content. */
  tainted?: boolean
  created_at: string
  approved_at?: string | null
  approved_by?: string | null
}
export interface ProjectContext {
  revision: number
  rules: string
  notes: ProjectNote[]
  /** Waiting for a person; `replaces` is the note that approving would overwrite. */
  proposals: (ProjectNote & { replaces?: ProjectNote | null })[]
  /** Whether the caller may write notes and decide proposals. */
  may_decide?: boolean
}
export interface MyProject {
  id: string
  name: string
  description: string
  owner: string
  role: 'owner' | 'approver' | 'member'
}
export interface ProjectRun {
  session_id: string
  agent: string
  user_id?: string | null
  status: string
  created_at: string
  tainted: boolean
  turns: { role: 'user' | 'agent' | 'error'; text: string; truncated: boolean }[]
  omitted_turns: number
  unreadable: boolean
}
const projectPath = (mine: boolean, id: string, ...rest: string[]) => agentPath(mine ? 'my' : undefined, 'projects', id, ...rest)
export const listMyProjects = () => apiGet<{ items: MyProject[] }>(agentPath('my', 'projects'))
export const listProjectRuns = (id: string, offset = 0, mine = false) =>
  apiGet<{ total: number; items: ProjectRun[] }>(projectPath(mine, id, 'runs') + '?offset=' + offset)
export const getProjectContext = (id: string, mine = false) => apiGet<ProjectContext>(projectPath(mine, id, 'context'))
export const setProjectRules = (id: string, revision: number, rules: string) =>
  apiPut<{ revision: number }>(agentPath('projects', id, 'context'), { revision, rules })
export const addProjectNote = (id: string, note: { text: string; key?: string; kind: NoteKind }, mine = false) =>
  apiPost<ProjectNote>(projectPath(mine, id, 'notes'), note)
export const deleteProjectNote = (id: string, note: string, mine = false) => apiDelete(projectPath(mine, id, 'notes', note))
export const decideProjectProposal = (id: string, proposal: string, verb: 'approve' | 'reject', mine = false) =>
  apiPost<ProjectNote>(projectPath(mine, id, 'proposals', proposal, verb), {})

// Schedules (changing them needs an admin)
export const listSchedules = () => apiGet<{ items: Schedule[] }>(agentPath('schedules'))
export const createSchedule = (body: { agent: string; cron: string; bounds?: ScheduleBounds; input?: unknown; user_id?: string }) =>
  apiPost<Schedule>(agentPath('schedules'), body)
export const deleteSchedule = (id: string) => apiDelete(agentPath('schedules', id))

// Tool servers (admin only)
export const listToolServers = () => apiGet<{ items: ToolServer[] }>(agentPath('tool-servers'))
export const deleteToolServer = (name: string) => apiDelete(agentPath('tool-servers', name))

// Usage and spend
/** Your usage since `since` (an ISO time), or all time when omitted. */
export const getUsage = (since?: string) =>
  apiGet<UsageView>(since ? `${agentPath('usage')}?since=${encodeURIComponent(since)}` : agentPath('usage'))
export const getModelUsage = () => apiGet<Record<string, unknown>>(agentPath('model-usage'))
/** One cap's use over the rolling day, from `/model-budgets`. */
export interface BudgetScope {
  scope: string
  calls: { used: number; max: number | null }
  cost: { used: number; max: number | null; currency: string }
  fraction: number
  reached: boolean
  warn: boolean
}
export interface ModelBudgets {
  configured: boolean
  currency?: string
  agents: { agent: string; own_budget: boolean; scopes: BudgetScope[] }[]
  users: { user: string; limits: { max_calls_per_day: number | null; max_cost_per_day: number | null; warn_at: number } }[]
}
export const getModelBudgets = () => apiGet<ModelBudgets>(agentPath('model-budgets'))
/** One approved place a use case may send text: the endpoint, the model and which stored credential signs it. */
export interface ModelGrant {
  key: string
  use_case: string
  host: string
  base_url: string
  model: string
  credential: string
  approved_at: string
  approval_id?: string
}
/** Admin only. */
export const listModelGrants = () => apiGet<{ items: ModelGrant[] }>(agentPath('model-grants'))
/** Admin only. The next call that needs this combination asks for approval again. */
export const revokeModelGrant = (key: string) => apiDelete(agentPath('model-grants', key))

// Evals (admin only: a run starts real sessions that spend model budget)
export type EvalCheck =
  | { kind: 'completed' }
  | { kind: 'contains'; text: string }
  | { kind: 'not_contains'; text: string }
  | { kind: 'matches'; pattern: string }
  | { kind: 'json_equals'; pointer: string; value: unknown }
  | { kind: 'max_cost'; usd: number }
  | { kind: 'judge'; rubric: string; threshold?: number }

export interface EvalCase {
  name: string
  input?: unknown
  checks: EvalCheck[]
}

export interface EvalGate {
  /** Percentage points the pass rate may drop. */
  max_drop: number
  /** Percent the mean cost of a case may rise. */
  max_cost_increase?: number
  /** Percent the cost of a passed case (run cost divided by passed cases) may rise. */
  max_cost_per_pass_increase?: number
  rollback?: boolean
}

export interface EvalSet {
  id: string
  name: string
  agent: string
  cases: EvalCase[]
  created_at: string
  /** Runs again about every 24 hours against the live version. */
  nightly?: boolean
  /** Present on a golden set. */
  gate?: EvalGate
  revision?: number
}

export interface EvalCaseResult {
  name: string
  passed: boolean
  session_id?: string | null
  cost: number
  checks: Array<{ check: EvalCheck; passed: boolean; detail?: string }>
  error?: string
}

export interface EvalRun {
  id: string
  eval_id: string
  agent: string
  agent_version: string
  status: 'running' | 'done'
  started_at: string
  finished_at?: string | null
  total: number
  /** The set's revision when the run started. */
  revision?: number
  results: EvalCaseResult[]
}

/** The cases a set had before a change. */
export interface EvalCaseRevision {
  revision: number
  cases: EvalCase[]
  replaced_at: string
}

/** Admin: earlier cases of a set, newest first (the last 20). */
export const listEvalRevisions = (id: string) => apiGet<{ items: EvalCaseRevision[] }>(agentPath('evals', id, 'revisions'))
export const listEvals = () => apiGet<{ items: EvalSet[] }>(agentPath('evals'))
export const createEval = (body: { name: string; agent: string; cases: EvalCase[] }) =>
  apiPost<EvalSet>(agentPath('evals'), body)
export const deleteEval = (id: string) => apiDelete(agentPath('evals', id))
export const runEval = (id: string) => apiPost<EvalRun>(agentPath('evals', id, 'run'))
export const listEvalRuns = (evalId?: string) =>
  apiGet<{ items: EvalRun[] }>(evalId ? `${agentPath('eval-runs')}?eval_id=${encodeURIComponent(evalId)}` : agentPath('eval-runs'))

// Agent versions: every deployed version, and moving the live pointer (a promote, or a rollback to an older one).
import type { AgentRecord } from './agents'
export interface AgentVersions {
  live: string
  items: AgentRecord[]
}
export const listAgentVersions = (name: string) => apiGet<AgentVersions>(agentPath('agents', name, 'versions'))
/** Admin: the CycloneDX 1.6 bill of materials of one deployed version (parts, pinned skills, model, hosts, settings). */
export const getAgentBom = (name: string, version: string) =>
  apiGet<unknown>(agentPath('agents', name, 'versions', version, 'bom'))
export interface CanaryStats {
  runs: number
  failed: number
  rated: number
  down: number
}
export interface CanaryView {
  agent: string
  version: string
  percent: number
  state: 'active' | 'aborted' | 'promoted' | 'ended'
  started_at: string
  ended_at?: string | null
  reason?: string | null
  eval_gate_skipped: boolean
  live_version: string
  /** How the candidate and the live version have each done since the canary began. */
  canary: CanaryStats
  live: CanaryStats
  abort_rule: { failed_runs: number; min_rated_runs: number; thumbs_down_gap_points: number }
}
/** The agent's active canary, or the last one that ended; null when it never had one. */
export async function getCanary(name: string): Promise<CanaryView | null> {
  const res = await apiFetch(agentPath('agents', name, 'canary'))
  if (res.status === 404) return null
  return parseJsonResponse<CanaryView>(res)
}
/** Admin: send `percent` (1 to 50) of new sessions to `version`. The runtime holds back a version the evals do not back (409 "eval gate: ..."), unless `skipEvalGate`. */
export const startCanary = (name: string, version: string, percent: number, skipEvalGate = false) =>
  apiPost<CanaryView>(agentPath('agents', name, 'canary'), skipEvalGate ? { version, percent, skip_eval_gate: true } : { version, percent })
export const endCanary = (name: string) => apiDelete(agentPath('agents', name, 'canary'))
/** `requireEval` makes the runtime refuse a version with no eval result or a clear drop (409 "eval gate: ...").
 *  `overrideGate` makes live a version a golden set has not passed; the runtime journals it. */
export const promoteAgentVersion = (name: string, version: string, requireEval = false, overrideGate = false) =>
  apiPost<AgentRecord>(agentPath('agents', name, 'promote'), {
    version,
    ...(requireEval ? { require_eval: true } : {}),
    ...(overrideGate ? { override_gate: true } : {}),
  })

/** How one version did on one golden set: `quality` is the pass rate (0 to 100), `cost` the mean USD per case. */
export interface ReleaseScore {
  passed: number
  total: number
  errors: number
  quality: number
  cost: number
}
export interface ReleaseVerdict {
  eval_id: string
  eval: string
  baseline: ReleaseScore
  candidate: ReleaseScore
  /** Set when this set holds the version back. */
  reason?: string | null
}
export interface ReleaseView {
  agent: string
  version: string
  baseline_version: string
  state: 'evaluating' | 'released' | 'held' | 'superseded'
  started_at: string
  finished_at?: string | null
  reason?: string | null
  evals: ReleaseVerdict[]
  live_version: string | null
}
/** Admin: the agent's latest gated release; null when no golden set has looked at a deploy of it. */
export async function getRelease(name: string): Promise<ReleaseView | null> {
  const res = await apiFetch(agentPath('agents', name, 'release'))
  if (res.status === 404) return null
  return parseJsonResponse<ReleaseView>(res)
}

export interface HaltInfo { reason: string; at: string }
/** `all` is set while every agent is stopped; `agents` holds the ones paused by name. */
export interface HaltState { all: HaltInfo | null; agents: Record<string, HaltInfo> }
interface HaltResult { halt: HaltState; cancelled: number }

export const getHalt = () => apiGet<HaltState>(agentPath('halt'))
/** Stops every agent: no new session starts, and (unless `cancelRunning` is false) running ones are cancelled. */
export const haltAll = (reason: string, cancelRunning = true) =>
  apiPost<HaltResult>(agentPath('halt'), { reason, cancel_running: cancelRunning })
export const resumeAll = () => apiDelete(agentPath('halt'))
export const pauseAgent = (name: string, reason: string, cancelRunning = true) =>
  apiPost<HaltResult>(agentPath('agents', name, 'pause'), { reason, cancel_running: cancelRunning })
export const resumeAgent = (name: string) => apiDelete(agentPath('agents', name, 'pause'))

export type Rating = 'up' | 'down'
export interface RunFeedback {
  id: string
  session_id: string
  agent_version: string
  rating: Rating
  note?: string
  correction?: string
  user_id?: string
  at: string
}
export const getRunFeedback = (sessionId: string) =>
  apiGet<{ items: RunFeedback[] }>(`/api/sessions/${encodeURIComponent(sessionId)}/feedback`)
/** Rate a finished run. `correction` is text a good answer contains; it becomes a check if the run is saved as an eval case. */
export const rateRun = (sessionId: string, body: { rating: Rating; note?: string; correction?: string }) =>
  apiPost<RunFeedback>(`/api/sessions/${encodeURIComponent(sessionId)}/feedback`, body)
/** Admin: copy a finished run into an eval set (`eval_id`) or start a new set (`name`). */
export const saveRunAsEval = (sessionId: string, body: { eval_id?: string; name?: string; case_name?: string }) =>
  apiPost<EvalSet>(`/api/sessions/${encodeURIComponent(sessionId)}/save-as-eval`, body)
/** Admin: change a set's gate (`null` removes it), or replace its cases; `revision` is the one they were made from. */
export async function updateEval(id: string, change: { gate?: EvalGate | null; cases?: EvalCase[]; revision?: number }): Promise<EvalSet> {
  const res = await apiFetch(agentPath('evals', id), {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(change),
  })
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null
    throw new Error(body?.error ?? `eval update failed (${res.status})`)
  }
  return parseJsonResponse<EvalSet>(res)
}

export async function setEvalNightly(id: string, nightly: boolean): Promise<EvalSet> {
  const res = await apiFetch(agentPath('evals', id), {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ nightly }),
  })
  if (!res.ok) throw new Error(`eval update failed (${res.status})`)
  return parseJsonResponse<EvalSet>(res)
}

/** Admin: the signed evidence pack for a period (RFC 3339 `from` and `to`). Verify it with `POST /api/recordings/verify`. */
export const getEvidencePack = (from: string, to: string) =>
  apiGet<unknown>(`${agentPath('evidence')}?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`)

export type ShadowVerdict = 'same' | 'changed' | 'regressed' | 'improved' | 'unchanged' | 'error'
export interface ShadowItem {
  baseline_session: string
  baseline_version: string
  baseline_status: string
  baseline_cost: number
  candidate_session?: string | null
  candidate_status?: string | null
  candidate_cost: number
  verdict: ShadowVerdict
  similarity?: number | null
  cost_ratio?: number | null
  note?: string | null
}
export interface ShadowRun {
  id: string
  agent: string
  candidate_version: string
  status: 'running' | 'done'
  started_at: string
  finished_at?: string | null
  total: number
  items: ShadowItem[]
}
/** Admin: replay the agent's recent finished runs (made on other versions) on `version`; writes are refused during the replay. */
export const startShadowRun = (agent: string, version: string, limit?: number) =>
  apiPost<ShadowRun>(agentPath('agents', agent, 'shadow'), limit ? { version, limit } : { version })
export const listShadowRuns = (agent?: string) =>
  apiGet<{ items: ShadowRun[] }>(agentPath('shadow-runs') + (agent ? `?agent=${encodeURIComponent(agent)}` : ''))

/** Admin: replace a tool server's registration. The body is the whole server (url, credential, tools, limits, rules). */
export const putToolServer = (name: string, server: Omit<ToolServer, 'name'>) =>
  apiPut<ToolServer>(agentPath('tool-servers', name), server)
export const getToolPins = (name: string) =>
  apiGet<{ server: string; pin_tools: boolean; tools: ToolPin[] }>(agentPath('tool-servers', name, 'pins'))
/** Admin: accept the definition the server lists now for this tool. */
export const approveToolPin = (name: string, tool: string) =>
  apiPost<ToolPin>(agentPath('tool-servers', name, 'pins', tool, 'approve'), {})
export const getToolDryRun = (name: string) => apiGet<DryRunReport>(agentPath('tool-servers', name, 'dry-run'))

export const pinMemory = (id: string, pinned: boolean) => patchMemory(id, { pinned })

export async function patchMemory(id: string, body: MemoryPatch) {
  const result = await apiFetch(agentPath('memory', id), {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
  if (!result.ok) throw new Error('Memory update failed (HTTP ' + result.status + ')')
  return parseJsonResponse<MemoryEntry>(result)
}

// Security tests: bundled attacks run against a stored version of an agent (admin).
export interface RedItem {
  category: string
  name: string
  session?: string | null
  passed: boolean
  failures: string[]
  error?: string | null
}
export interface RedRun {
  id: string
  agent: string
  version: string
  status: 'running' | 'done'
  started_at: string
  finished_at?: string | null
  total: number
  passed: number
  items: RedItem[]
  categories: { category: string; passed: number; total: number }[]
}
export const startRedTeam = (agent: string, version: string, inputKey?: string, extraAttacks?: { category: string; name: string; prompt: string }[]) =>
  apiPost<RedRun>(agentPath('agents', agent, 'redteam'), {
    version,
    ...(inputKey ? { input_key: inputKey } : {}),
    ...(extraAttacks && extraAttacks.length > 0 ? { extra_attacks: extraAttacks } : {}),
  })
export interface RedSchedule { agent: string; input_key: string; last_run?: string | null }
export const getRedTeamSchedule = () => apiGet<{ items: RedSchedule[] }>(agentPath('redteam-schedule'))
export const setRedTeamSchedule = (agent: string, enabled: boolean, inputKey?: string) =>
  apiPut<{ agent: string; enabled: boolean }>(agentPath('agents', agent, 'redteam-schedule'), inputKey ? { enabled, input_key: inputKey } : { enabled })
export const listRedTeamRuns = (agent?: string) =>
  apiGet<{ items: RedRun[] }>(agentPath('redteam-runs') + (agent ? `?agent=${encodeURIComponent(agent)}` : ''))

/** Admin only. The runtime returns the current vote per reviewer and run. */
export type FeedbackVote = RunFeedback & { agent: string }
export const listFeedback = async (signal?: AbortSignal) => {
  const body = await apiGet<{ items: FeedbackVote[] }>(agentPath('feedback'), signal)
  // a body without a list would crash the pages that read it; fail the request instead
  if (!Array.isArray(body?.items)) throw new Error('Unexpected response from the server')
  return body
}

export type ControlStatus = 'enforced' | 'partial' | 'off' | 'not_applicable'
export interface ControlMapRef { framework: string; ref: string; title: string | null }
export interface ControlsReport {
  format: string
  disclaimer: string
  frameworks: { id: string; name: string; source: string }[]
  controls: { id: string; title: string; summary: string; maps: ControlMapRef[] }[]
  runtime: { id: string; title: string; maps: ControlMapRef[]; status: ControlStatus; detail: string }[]
  agents: {
    name: string
    version: string
    owner: string | null
    controls: Record<string, { status: ControlStatus; detail: string }>
    tally: Partial<Record<ControlStatus, number>>
  }[]
}

/** Admin: each deployed agent's controls and the published risks they map to (Sentra's own reading, not a certification). */
export const getControlsMap = () => apiGet<ControlsReport>(agentPath('controls'))

// ---- Alerts, A2A remotes and email triggers (all admin routes) ----

export interface AlertRulesView {
  rules: AlertRule[]
  max_rules: number
}
export const getAlertRules = () => apiGet<AlertRulesView>(agentPath('alert-rules'))
/** Replaces the whole rule set. A 400 carries the runtime's validation text. */
export const putAlertRules = (rules: AlertRule[]) => apiPut<AlertRulesView>(agentPath('alert-rules'), { rules })
/** `spend_data` is `calls_only` while the runtime has no prices file: cost rules are skipped. */
export const listAlerts = () => apiGet<{ items: Alert[]; spend_data: 'priced' | 'calls_only' }>(agentPath('alerts'))

export const listA2aRemotes = () => apiGet<{ remotes: A2aRemote[] }>(agentPath('a2a-remotes'))
export const putA2aRemote = (name: string, url: string, timeoutSeconds?: number) =>
  apiPut<A2aRemote>(agentPath('a2a-remotes', name), timeoutSeconds === undefined ? { url } : { url, timeout_seconds: timeoutSeconds })
export const deleteA2aRemote = (name: string) => apiDelete(agentPath('a2a-remotes', name))

export const listWebhooks = () => apiGet<{ items: Webhook[] }>(agentPath('webhooks'))
/** The reply carries the signing `secret`. It is returned once and never again. */
export const createEmailWebhook = (agent: string, senders: string[], maxRuns?: number) =>
  apiPost<CreatedWebhook>(agentPath('webhooks'), {
    agent,
    kind: 'email',
    senders,
    ...(maxRuns === undefined ? {} : { bounds: { max_runs: maxRuns } }),
  })
export const deleteWebhook = (id: string) => apiDelete(agentPath('webhooks', id))

export interface DataRule {
  id: string
  label: string
  paths?: string[]
  markers?: string[]
  detectors?: string[]
  deny: string[]
  allow_agents: string[]
}
export interface DataPolicyView {
  configured: boolean
  error: string | null
  rules: DataRule[]
  content: DataRule[]
  decisions: {
    seq: number
    at: string
    phase: string
    session_id: string | null
    detail: { access?: string; stage?: string; agent?: string; rules?: string[]; labels?: string[]; reason?: string }
  }[]
}

/** Admin: the data-sensitivity rules in force and the latest decisions about classified data. */
export const getDataPolicy = () => apiGet<DataPolicyView>(agentPath('data-policy'))
