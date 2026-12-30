// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { apiDelete, apiFetch, apiGet, apiPost, apiPostVoid, apiPut } from './client'
import type { NetworkEvidenceRow } from '../lib/networkEvidence'
import type { StoredPolicy } from '../lib/changesetPolicy'
import type { UseCaseSpec } from '../lib/useCaseSpec'
import { formatHttpErrorBody } from '../utils/apiError'
import { parseJsonResponse } from '../utils/parseJsonResponse'

export interface AgentManifest {
  egress_mode?: "deny" | "ask" | "sentinel"
  egress_approval_timeout_seconds?: number
  egress_rules?: { host: string; methods?: string[]; path_prefixes?: string[]; max_body_bytes?: number }[]
  dlp?: boolean
  skills?: string[]
  skill_scope?: string
  cell_backend?: "template" | "firecracker" | "qemu"
  resources?: { vcpus: number; memory_mib: number }
  gpus?: number
  confidential?: "off" | "auto" | "required"
  template: string
  credentials?: string[]
  egress_allow_hosts?: string[]
  allow_private_networks?: boolean
  runtime_port?: number
  ttl_seconds?: number
  max_concurrent_sessions?: number
  /** Who answers for this agent (a person or team). */
  owner?: string
  /** Where this agent sits in the org (shown by `GET /v1/org`). */
  department?: string
  role?: string
  reports_to?: string
  /** The agents this one may call over A2A. Absent: no limit. An empty list: none. */
  may_call?: string[]
  /** Named lists of skills, added to `skills` and pinned when the agent is deployed. */
  skill_sets?: string[]
  /** Circuit breaker on brokered requests per session. */
  sequence?: { max_writes?: number; max_tool_calls?: number; max_repeats?: number }
  /** Checks on what responses carry back to the agent. */
  guardrails?: {
    injection?: 'off' | 'flag' | 'block'
    pii?: 'off' | 'flag' | 'redact'
    input_pii?: 'off' | 'flag' | 'redact' | 'block'
  }
  idle_hibernate_seconds?: number
  warm_pool_size?: number
  /** Per-user home disk — sessions must pass user_id (multi-tenant Merion). */
  home_volume?: { per_user?: boolean; name?: string; guest_path?: string }
  /** node runs worker.mjs. claude, codex, gemini, and opencode run that CLI inside the template. */
  runtime?: 'node' | 'claude' | 'codex' | 'gemini' | 'opencode'
}

export interface AgentRecord {
  name: string
  version: string
  digest_sha256: string
  manifest: AgentManifest
  created_at: string
}

export type StartPolicy = 'prefer-warm' | 'require-warm' | 'cold-only'

export interface SessionView {
  start_policy?: StartPolicy
  start_mode?: 'warm' | 'cold'
  startup_ms?: number | null
  expires_at?: string | null
  sandbox_released?: boolean
  id: string
  agent: string
  agent_version: string
  sandbox_id: string
  status: string
  input?: unknown
  created_at: string
  updated_at: string
  last_event_seq: number
  request_id?: string | null
  error?: string | null
  parent_session_id?: string | null
  /** The finished run this one was started from with "Run again". Not a fork: the new run started cold. */
  rerun_of?: string | null
  user_id?: string | null
  /** The agent has paused for a person. `status` stays `running`. */
  waiting?: boolean
}

export async function listAgents(): Promise<{ items: AgentRecord[] }> {
  return apiGet('/api/agents')
}

export interface OrgAgent {
  name: string
  version: string
  role: string | null
  reports_to: string | null
  owner: string | null
  may_call: string[] | null
}

export interface OrgView {
  departments: { name: string; agents: OrgAgent[] }[]
  unassigned: OrgAgent[]
  edges: { from: string; to: string }[]
  problems: { agent: string; problem: string }[]
}

export async function getOrg(): Promise<OrgView> {
  return apiGet('/api/org')
}

export interface SystemDeployResult {
  name: string
  agents: { name: string; version: string }[]
  schedules: { id: string; agent: string; cron: string; created: boolean }[]
  org: OrgView
}

/** Deploys agents, their schedules and a permissions preset together; `dryRun` only checks and returns the plan. */
export async function deploySystem(body: {
  name: string
  permissions?: 'manual' | 'full-mesh' | 'hierarchy' | 'isolated'
  department?: string
  agents: { name: string; bundle_base64: string; manifest: AgentManifest }[]
  schedules?: { agent: string; cron: string; input?: unknown }[]
  dry_run?: boolean
}): Promise<SystemDeployResult | { dry_run: true; plan: unknown }> {
  return apiPost('/api/systems/deploy', body)
}

export interface TemplatePreview {
  repo: string
  commit: string
  path: string
  name: string
  /** Repeat this as `confirm` to deploy exactly what the preview showed. */
  digest: string
  grants: {
    runtime: string
    credentials: string[]
    egress_allow_hosts: string[]
    identity_hosts: string[]
    allow_private_networks?: boolean
    may_call: string[] | null
  }
  manifest: AgentManifest
  bundle_bytes: number
  files: string[]
}

/**
 * An agent from a template in a public GitHub repository, pinned to a full 40-character commit. Without `confirm`
 * it only previews; deploying means passing the preview's `digest` back as `confirm`.
 */
export async function deployTemplate(body: {
  name: string
  repo: string
  commit: string
  path?: string
  overrides?: Partial<Pick<AgentManifest, 'owner' | 'department' | 'role' | 'reports_to' | 'may_call'>>
  confirm?: string
}): Promise<{ preview: true; template: TemplatePreview } | { template: TemplatePreview; agent: AgentRecord }> {
  return apiPost('/api/templates/deploy', body)
}

export async function getAgent(name: string): Promise<AgentRecord> {
  return apiGet(`/api/agents/${encodeURIComponent(name)}`)
}

export async function deployAgent(body: {
  name: string
  bundle_base64: string
  manifest: AgentManifest
}): Promise<AgentRecord> {
  return apiPost('/api/agents', body)
}

export async function listSessions(): Promise<{ items: SessionView[] }> {
  return apiGet('/api/sessions')
}

export async function getSession(id: string): Promise<SessionView> {
  return apiGet(`/api/sessions/${encodeURIComponent(id)}`)
}

export interface MerionCockpit {
  session_id: string
  agent: string
  status: string
  tainted_by?: string[]
  taint_visible?: boolean
  /** Count of egress.connect / ebpf.* audit rows for this session. */
  egress_connects?: number
  drop_reasons?: unknown
  /** `net.drop` and `net.coverage` journal rows: what the host dropped, and whether it could be read. */
  network_evidence?: NetworkEvidenceRow[]
  pending_approvals?: Array<{
    id: string
    prompt: string
    status: string
    kind?: string
    subject?: string | null
    /** For a `changeset` approval: the diff to review (see lib/changeset.ts). */
    planned_action?: unknown
    /** Labelled fields to read before deciding; a `git-publish` approval carries its diff here, a `git-review` one its text. */
    preview?: unknown
  }>
  /** Approved by a person, but FluxVM could not apply the changeset. Nothing changed in the cell. */
  failed_applies?: Array<{
    id: string
    prompt: string
    apply_error: string
    decided_at?: string | null
  }>
  /** What the operator's model budget for this agent has used. Null when no budget applies. `error` when it cannot be read. */
  budget?: {
    error?: string
    agent?: string
    reached?: boolean
    /** True when a cap is at or past the operator's warning share but not yet reached. */
    warn?: boolean
    warn_at?: number
    scopes?: Array<{
      scope: 'day' | 'run' | 'goal' | 'user'
      calls: { used: number; max: number | null }
      cost: { used: number; max: number | null; currency?: string }
      /** The closest any cap in this scope is to its limit, 0 to 1. */
      fraction?: number
      reached: boolean
      warn?: boolean
    }>
  } | null
  last_decisions?: Array<{
    action?: string
    phase?: string
    at?: string
    detail?: unknown
  }>
  active_goal?: {
    id: string
    title: string
    status: string
    href?: string
    plan?: Array<{
      id: string
      title: string
      status: string
      requires_approval?: boolean
    }>
  } | null
  recent_artifacts?: Array<{
    id: string
    kind: string
    title: string
    href?: string
    created_at?: string
  }>
  evidence_class?: string
  honesty?: string
  security_profile?: string | null
  browser_page?: string
  browser_view?: string
  browser_screenshot?: string
  browser_screencast?: string
  browser?: {
    ready?: boolean
    cdp?: boolean
    confined?: boolean
    enabled?: boolean
    tools_allowed?: boolean
    tainted_by?: string[]
    evidence_class?: string
    honesty?: string
    agent_paused_reason?: string | null
    network_identity?: string
    badge?: {
      evidence?: string
      operator_can_read?: boolean
      host_recover?: string
      browser?: string
      proxy?: string
      agent_paused_reason?: string | null
      network_identity?: string | null
      honesty?: string
    }
  }
  agent_paused_reason?: string | null
  browse?: {
    goal_id?: string | null
    steps?: number
    network_identity?: string | null
    cookie_jar?: string
    origins?: string[]
  }
  badge?: {
    evidence?: string
    operator_can_read?: boolean
    host_recover?: string
    browser?: string
    proxy?: string
    honesty?: string
  }
  attestation?: {
    security_profile?: string | null
    image_hash?: string | null
    evidence_class: string
    snp_launch_verified: boolean
    tdx_launch_verified: boolean
    host_recover_allowed: boolean
    operator_can_read: boolean
    honesty: string
  }
  vault?: {
    secret_backend?: string
    unwrap_required?: boolean
    unlocked?: boolean
    honesty?: string
  }
}

export interface DemoInfo {
  id: string
  title: string
  description: string
  /** Lower-case file extensions without the dot. */
  accepts: string[]
  max_bytes: number
  /** False for a use case a user deployed. */
  builtin?: boolean
  has_sample?: boolean
  /** Set when the use case sends the extracted text to a model endpoint. */
  model?: { host: string; model: string } | null
}

export interface DemoResult {
  demo?: string
  session_id: string
  agent?: string
  goal_id?: string
  artifact_id?: string
  artifact_title?: string
  artifacts?: Array<{ id: string; title: string; kind: string }>
  egress_connects?: number
  honesty?: string
  /** `sealed: false` (evidence `simulated`) means the local simulator ran it: no VM, no network policy. */
  badge?: { evidence?: string; sealed?: boolean }
  /** 0 or 1: extracted text sent to a model by the host (the cell itself stays offline). */
  model_calls?: number
  model?: { host: string; model: string; first_use_approved: boolean } | null
  filename?: string
  extract_chars?: number
  error?: string
}

/** Several files in one call: one cell per file, grouped under one batch id. */
export interface BatchResult {
  batch_id: string
  demo: string
  count: number
  ok: number
  failed: number
  egress_connects: number
  results: Array<{
    filename: string
    ok: boolean
    skipped?: boolean
    status?: number
    error?: string
    result?: DemoResult
  }>
}

/** Kept for existing imports; the PDF brief is one demo among several. */
export type PdfBriefDemoResult = DemoResult

/** The one-click Merion demos this runtime can run. */
export async function listDemos(): Promise<DemoInfo[]> {
  const out = await apiGet<{ demos: DemoInfo[] }>('/api/demos')
  return out.demos ?? []
}

/** Create or replace a user-defined use case (declarative: no code). */
export async function saveDemo(
  spec: UseCaseSpec,
): Promise<{ id: string; builtin: boolean; replaced: boolean }> {
  return apiPost('/api/demos', spec)
}

/** Remove a user-defined use case. Built-ins are refused by the runtime. */
export async function deleteDemo(id: string): Promise<void> {
  return apiDelete(`/api/demos/${encodeURIComponent(id)}`)
}

export interface MerionStatus {
  merion_mode: boolean
  signature_required: boolean
  trusted_signers: number
  fluxvm: { ready: boolean; error?: string | null }
  demo_template: string
  demos: { builtin: number; custom: number }
}

/** Merion readiness: Merion mode, trusted signers, FluxVM, demo counts. */
export function merionStatus(): Promise<MerionStatus> {
  return apiGet<MerionStatus>('/api/merion/status')
}

/**
 * Deploy a signed `.merionpack.json` (admin). The file text is sent untouched:
 * its `deploy_json` is the exact string that was signed.
 */
export async function deployPackFile(
  text: string,
): Promise<{ name: string; policy: string | null; signed: boolean }> {
  const res = await apiFetch('/api/packs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: text,
  })
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    throw new Error(formatHttpErrorBody(res.status, res.statusText, body))
  }
  return parseJsonResponse(res)
}

/** Run one demo (multipart `file`). Omit the file to use the demo's built-in sample. */
export async function runDemo(id: string, file?: File | null): Promise<DemoResult> {
  const fd = new FormData()
  if (file) {
    fd.append('file', file, file.name || 'input')
  }
  const res = await apiFetch(`/api/demos/${encodeURIComponent(id)}`, {
    method: 'POST',
    body: fd,
  })
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    throw new Error(formatHttpErrorBody(res.status, res.statusText, body))
  }
  return parseJsonResponse<DemoResult>(res)
}

/** Run a use case on several files. A 207 (some files failed) still returns the report. */
export async function runDemoBatch(id: string, files: File[]): Promise<BatchResult> {
  const fd = new FormData()
  for (const file of files) fd.append('file', file, file.name || 'input')
  const res = await apiFetch(`/api/demos/${encodeURIComponent(id)}`, { method: 'POST', body: fd })
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    throw new Error(formatHttpErrorBody(res.status, res.statusText, body))
  }
  return parseJsonResponse<BatchResult>(res)
}

/** One-click PDF → brief.md (multipart). Omit file to use the lab sample. */
export function demoPdfBrief(file?: File | null): Promise<DemoResult> {
  return runDemo('pdf-brief', file)
}

export interface BrowserView {
  mode: string
  honesty?: string
  note?: string
  screenshot?: string
  tabs: Array<{ id: string; title: string; url: string; type?: string }>
}

export interface BrowserScreenshot {
  session_id: string
  mime: string
  image_base64: string
  title?: string
  url?: string
  mode?: string
  honesty?: string
}

export async function getSessionCockpit(id: string): Promise<MerionCockpit> {
  return apiGet(`/api/sessions/${encodeURIComponent(id)}/cockpit`)
}

export interface RunReport {
  session_id: string
  agent: string
  status: string
  generated_at: string
  did: Array<{ at: string; type: string; summary: string; source: string }>
  checked: Array<{ check: string; result: 'passed' | 'failed'; source: string }>
  not_checked: string[]
  remaining: Array<{ what: string }>
  rollback: Array<{ item: string; state: string; note?: string }>
}

export async function getSessionReport(id: string): Promise<RunReport> {
  return apiGet(`/api/sessions/${encodeURIComponent(id)}/report`)
}

export async function getSessionBrowserView(id: string): Promise<BrowserView> {
  return apiGet(`/api/sessions/${encodeURIComponent(id)}/browser/view`)
}

export async function getSessionBrowserScreenshot(id: string): Promise<BrowserScreenshot> {
  return apiGet(`/api/sessions/${encodeURIComponent(id)}/browser/screenshot`)
}

/** Try again to apply a changeset a person approved but FluxVM could not apply. A person asks; nothing retries alone. */
export async function retryApply(id: string): Promise<unknown> {
  return apiPost(`/api/approvals/${encodeURIComponent(id)}/retry-apply`, {})
}

export async function decideApproval(
  id: string,
  body: { decision: 'approved' | 'denied'; comment?: string },
): Promise<unknown> {
  return apiPost(`/api/approvals/${encodeURIComponent(id)}`, body)
}

/** A second model's view of an approval. Advice for the person deciding: it never approves, denies or delays anything. */
export interface SecondOpinion {
  approval_id: string
  model: string
  score: number
  verdict: 'looks_routine' | 'unsure' | 'concern'
  reason: string
  at: string
}

/** The second opinion on an approval, or null when none was asked for (the feature is off, or it has not answered yet). */
export async function getSecondOpinion(id: string): Promise<SecondOpinion | null> {
  try {
    const res = await apiFetch(`/api/approvals/${encodeURIComponent(id)}/second-opinion`)
    return res.ok ? ((await res.json()) as SecondOpinion) : null
  } catch {
    return null
  }
}

/** Start a throwaway child agent for one task. Its requests come out of this run's own budget. Administrators only. */
export async function spawnEphemeral(
  id: string,
  body: {
    input: unknown; max_tool_calls: number; ttl_seconds: number; max_writes?: number
    egress_allow_hosts?: string[]; credentials?: string[]; skills?: string[]
  },
): Promise<{ session: SessionView; agent: string; base: string }> {
  return apiPost(`/api/sessions/${encodeURIComponent(id)}/ephemeral`, body)
}

export interface SpeculateResult {
  approval: { id: string } | null
  changeset: { id: string; state: string; command: string; exit_code?: number | null }
}

/** Run `command` in the session VM and stage its file changes for approval. */
export async function speculateSession(
  id: string,
  body: { command: string; paths: string[]; ttl_seconds?: number },
): Promise<SpeculateResult> {
  return apiPost(`/api/sessions/${encodeURIComponent(id)}/speculate`, body)
}

/** Admin only. `null` when the user has no policy for that agent. */
export async function getChangesetPolicy(user: string, agent: string): Promise<StoredPolicy | null> {
  try {
    return await apiGet<StoredPolicy>(
      `/api/users/${encodeURIComponent(user)}/changeset-policies/${encodeURIComponent(agent)}`,
    )
  } catch (e) {
    if (e instanceof Error && /404|no policy/i.test(e.message)) return null
    throw e
  }
}

export async function setChangesetPolicy(
  user: string,
  agent: string,
  body: Record<string, unknown>,
): Promise<StoredPolicy> {
  return apiPut(
    `/api/users/${encodeURIComponent(user)}/changeset-policies/${encodeURIComponent(agent)}`,
    body,
  )
}

export async function removeChangesetPolicy(user: string, agent: string): Promise<void> {
  return apiDelete(`/api/users/${encodeURIComponent(user)}/changeset-policies/${encodeURIComponent(agent)}`)
}

export async function createSession(body: {
  start_policy?: StartPolicy
  agent: string
  input?: unknown
  ttl_seconds?: number
  request_id?: string
  /** Marks a "Run again": the finished run of the same agent this one starts from. */
  rerun_of?: string
  /** Stamped by sentrad from JWT for non-admins; admins may set explicitly. */
  user_id?: string
}): Promise<SessionView> {
  return apiPost('/api/sessions', body)
}

export async function deleteSession(id: string): Promise<void> {
  return apiDelete(`/api/sessions/${encodeURIComponent(id)}`)
}

/** Admin: erase an ended session's record and events. 409 until the session has ended and its sandbox is released. */
export async function purgeSession(id: string): Promise<void> {
  await apiPostVoid(`/api/sessions/${encodeURIComponent(id)}/purge`, {})
}

export async function sessionAction(
  id: string,
  action: 'steer' | 'cancel' | 'hibernate' | 'resume',
  body?: unknown,
): Promise<unknown> {
  return apiPost(`/api/sessions/${encodeURIComponent(id)}/${action}`, body ?? {})
}

export interface ArtifactItem {
  body?: string
  goal_id?: string | null
  content_type?: string | null
  id: string
  kind: string
  title: string
  created_at: string
  session_id?: string | null
  agent?: string | null
  expires_at?: string | null
  metadata?: { demo?: string } | null
}

export type DiffLine = { op: 'same' | 'add' | 'del'; line: string }

export interface ArtifactDiff {
  a: { id: string; title: string; created_at: string }
  b: { id: string; title: string; created_at: string }
  summary: { added: number; removed: number; unchanged: number }
  lines: DiffLine[]
}

/** Run history across sessions (admin). Newest first. */
export async function listArtifacts(params: {
  use_case?: string
  since?: string
  limit?: number
} = {}): Promise<ArtifactItem[]> {
  const qs = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') qs.set(k, String(v))
  const suffix = qs.toString() ? `?${qs}` : ''
  return (await apiGet<{ items: ArtifactItem[] }>(`/api/artifacts${suffix}`)).items
}

export async function diffArtifacts(older: string, newer: string): Promise<ArtifactDiff> {
  return apiGet(`/api/artifacts/${encodeURIComponent(older)}/diff/${encodeURIComponent(newer)}`)
}

export interface ApprovalItem {
  planned_action?: unknown
  preview?: { kind: string; fields: { label: string; value: string }[] } | null
  comment?: string | null
  decided_by?: string | null
  apply_error?: string | null
  grant_scope?: string | null
  broker_held?: boolean
  id: string
  session_id: string
  kind: string
  subject?: string | null
  prompt: string
  status: 'pending' | 'approved' | 'denied' | string
  created_at: string
  decided_at?: string | null
}

export async function listApprovals(): Promise<ApprovalItem[]> {
  return (await apiGet<{ items: ApprovalItem[] }>('/api/approvals')).items
}

export interface AuditRow {
  prev_hash?: string
  seq: number
  at: string
  session_id?: string | null
  phase: string
  action: string
  subject?: string | null
  detail?: unknown
  hash: string
}

export interface AuditPage {
  items: AuditRow[]
  chain: { entries: number; chain_ok: boolean; broken_at?: number | null }
}

export async function listAudit(limit = 100, sessionId?: string): Promise<AuditPage> {
  const qs = new URLSearchParams({ limit: String(limit) })
  if (sessionId) qs.set('session_id', sessionId)
  return apiGet(`/api/audit/agent-actions?${qs}`)
}

export interface TriggerItem {
  next_scan_at?: string | null
  seen?: number
  id: string
  use_case: string
  kind: 'webhook' | 'folder'
  enabled: boolean
  runs: number
  last_run_at?: string | null
  last_error?: string | null
  dir?: string | null
  interval_seconds?: number | null
  cron?: string | null
  hook?: string | null
}

export async function listTriggers(): Promise<{ items: TriggerItem[]; watch_root_configured: boolean }> {
  return apiGet('/api/triggers')
}

/** A webhook trigger's `secret` comes back once, here, and is never listed again. */
export async function createTrigger(body: {
  cron?: string
  use_case: string
  kind: 'webhook' | 'folder'
  dir?: string
  interval_seconds?: number
}): Promise<TriggerItem & { secret?: string }> {
  return apiPost('/api/triggers', body)
}

export async function deleteTrigger(id: string): Promise<void> {
  return apiDelete(`/api/triggers/${encodeURIComponent(id)}`)
}

/** The signed, masked recording of a session. A 404 means the host has recording off. */
export async function getSessionRecording(id: string): Promise<import('../lib/recording').SignedRecording> {
  return apiGet(`/api/sessions/${encodeURIComponent(id)}/recording`)
}

export async function verifyRecording(signed: unknown): Promise<{ valid: boolean; signer?: string; reason?: string }> {
  return apiPost('/api/recordings/verify', signed)
}

export interface SkillRecord {
  name: string
  version: string
  digest_sha256: string
  description?: string | null
  /** Absent means a base skill every agent can use. */
  scope?: string | null
  files: Array<{ path: string; size: number; executable: boolean }>
  created_at: string
  signature?: SkillSignature
}

export async function listSkills(): Promise<{ items: SkillRecord[] }> {
  return apiGet('/api/skills')
}

export function skillVersions(name: string, signal?: AbortSignal) {
  return apiGet<{ current: SkillRecord; versions: SkillRecord[] }>(
    `/api/skills/${encodeURIComponent(name)}`, signal,
  )
}

export interface SkillSet {
  name: string
  description?: string | null
  skills: string[]
  updated_at: string
}

export const listSkillSets = () => apiGet<{ items: SkillSet[] }>('/api/skill-sets')

export const putSkillSet = (name: string, body: { description?: string; skills: string[] }) =>
  apiPut<SkillSet>(`/api/skill-sets/${encodeURIComponent(name)}`, body)

export interface SkillSetDrift {
  set: string
  agents_behind: {
    agent: string
    version: string
    behind: { skill: string; pinned: string; latest: string }[]
    missing: string[]
  }[]
  up_to_date: number
}

/** Which deployed agents name this set but run a skill that is not what the set now gives. */
export const skillSetDrift = (name: string) =>
  apiGet<SkillSetDrift>(`/api/skill-sets/${encodeURIComponent(name)}/drift`)

export interface LibraryPreview {
  repo: string
  commit: string
  path: string
  prefix: string
  scope: string | null
  /** Repeat as `confirm` to import exactly what the preview showed. */
  digest: string
  conflicts: number
  skills: {
    name: string
    version: string
    status: 'new' | 'unchanged' | 'conflict'
    description: string | null
    files: number
    executable: string[]
    /** `refused` blocks the whole import. */
    signature?: 'none' | 'unchecked' | 'verified' | 'refused'
  }[]
}

/**
 * Skills from a public GitHub repository, pinned to a full 40-character commit. Without `confirm` it only
 * previews; importing means passing the preview's `digest` back as `confirm`.
 */
export const importSkillLibrary = (body: {
  repo: string
  commit: string
  path?: string
  prefix?: string
  scope?: string
  confirm?: string
}) =>
  apiPost<{ preview: true; library: LibraryPreview } | { library: LibraryPreview; record: unknown }>(
    '/api/skill-libraries/import',
    body,
  )

export interface SkillScore {
  passed: number
  total: number
  errors: number
  /** Pass rate, 0 to 100. */
  quality: number
  cost: number
}

/** How one version of a skill did against the golden sets of the agents that use it. */
export interface SkillGate {
  id: string
  skill: string
  version: string
  state: 'evaluating' | 'released' | 'held' | 'superseded'
  reason?: string | null
  started_at: string
  agents: {
    agent: string
    baseline_version: string
    candidate_version: string
    evals: { eval: string; baseline: SkillScore; candidate: SkillScore }[]
  }[]
}

export const getSkillGates = (name: string) =>
  apiGet<{ current: string | null; items: SkillGate[] }>(`/api/skills/${encodeURIComponent(name)}/gate`)

/** Admin: make a stored version current, whatever its golden sets said. */
export const promoteSkill = (name: string, version: string) =>
  apiPost<{ name: string; current: string }>(
    `/api/skills/${encodeURIComponent(name)}/versions/${encodeURIComponent(version)}/promote`,
    {},
  )

export interface SkillSignature {
  public_key: string
  signature: string
}

export interface SkillPublication {
  name: string
  scope?: string
  description?: string
  files: { path: string; executable: boolean; content_base64: string }[]
  /** Required when the runtime only accepts signed skills. */
  signature?: SkillSignature
}

/** `gate` is present when the version was stored but is not current until golden sets pass it. */
export const publishSkill = (body: SkillPublication) =>
  apiPost<SkillRecord & { gate?: SkillGate }>('/api/skills', body)

export interface GitPublication {
  approval_id: string
  remote: string | null
  branch: string | null
  status: string
  published: boolean
  apply_error: string | null
  pull_request_url: string | null
}

export interface PublishableChangesets {
  /** Why nothing new can be published (the session has ended, or is a shadow run). */
  blocked: string | null
  remotes: Array<{ name: string; base: string; repo: string | null }>
  changesets: Array<{ changeset_id: string; command: string | null; publications: GitPublication[] }>
}

/** Admin only: the session's applied changesets and the Git remotes its agent may publish to. */
export async function getPublishableChangesets(id: string): Promise<PublishableChangesets> {
  return apiGet(`/api/sessions/${encodeURIComponent(id)}/changesets`)
}

/** Admin only. Opens a `git-publish` approval; nothing is pushed until it is approved. */
export async function publishChangeset(
  id: string,
  changesetId: string,
  body: { remote: string; title?: string; description?: string },
): Promise<unknown> {
  return apiPost(`/api/sessions/${encodeURIComponent(id)}/changesets/${encodeURIComponent(changesetId)}/publish`, body)
}
