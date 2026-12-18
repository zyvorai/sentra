// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import type { AgentRecord, SessionView } from '../api/agents'
import type { EvalRun, EvalSet, ShadowRun, Schedule } from '../api/agentGateway'
import { hiddenChanges, ruleDelta, skillDelta } from './releaseImpact'
import { DAY, summarize } from './agentInsights'
import { compareRuns, completedRuns } from './evalComparison'
import { readiness } from './evalReadiness'

export function reviewLink(agent:string, version:string) {
  return '/app/release-review?' + new URLSearchParams({agent, version})
}

interface Change {
  area: 'Access' | 'Execution' | 'Capacity' | 'Data' | 'Controls' | 'Skills' | 'Additional'
  field: string
  before: string
  after: string
}

export function manifestChanges(live:AgentRecord, candidate:AgentRecord) {
  const a = live.manifest, b = candidate.manifest
  const changes:Change[] = []
  function field(area:Change['area'], name:string, x:unknown, y:unknown) {
    if (x !== y) changes.push({area,field:name,before:String(x ?? 'Default'),after:String(y ?? 'Default')})
  }
  for (const key of ['credentials','egress_allow_hosts'] as const) {
    const left = new Set(a[key] ?? [])
    const right = new Set(b[key] ?? [])
    for (const value of [...new Set([...left,...right])].sort()) {
      if (left.has(value) === right.has(value)) continue
      changes.push({area:'Access',field:key === 'credentials' ? 'Credential reference' : 'Outbound host',
        before:left.has(value) ? value : '—',after:right.has(value) ? value : '—'})
    }
  }
  field('Access','Private networks',a.allow_private_networks,b.allow_private_networks)
  field('Execution','Deployment digest',live.digest_sha256,candidate.digest_sha256)
  for (const key of ['template','runtime','runtime_port','owner'] as const)
    field('Execution',key,a[key],b[key])
  for (const key of ['warm_pool_size','max_concurrent_sessions','ttl_seconds','idle_hibernate_seconds'] as const)
    field('Capacity',key,a[key],b[key])
  field('Data','Per-user storage',a.home_volume?.per_user,b.home_volume?.per_user)
  field('Data','Volume name',a.home_volume?.name,b.home_volume?.name)
  for (const key of ['max_writes','max_repeats','max_tool_calls'] as const)
    field('Controls',key,a.sequence?.[key],b.sequence?.[key])
  for (const key of ['injection','pii','input_pii'] as const)
    field('Controls',key,a.guardrails?.[key],b.guardrails?.[key])
  field('Execution','Cell backend',a.cell_backend,b.cell_backend)
  field('Capacity','vCPUs',a.resources?.vcpus,b.resources?.vcpus)
  field('Capacity','Memory (MiB)',a.resources?.memory_mib,b.resources?.memory_mib)
  field('Capacity','GPUs',a.gpus,b.gpus)
  field('Data','Home volume enabled',!!a.home_volume,!!b.home_volume)
  field('Data','Guest mount path',a.home_volume?.guest_path,b.home_volume?.guest_path)
  field('Controls','Confidential computing',a.confidential ?? 'off',b.confidential ?? 'off')
  field('Controls','Sensitive data review',!!a.dlp,!!b.dlp)
  field('Controls','Approval timeout (seconds)',a.egress_approval_timeout_seconds,b.egress_approval_timeout_seconds)
  field('Access','Unlisted hosts',a.egress_mode ?? 'deny',b.egress_mode ?? 'deny')
  const rules = ruleDelta(a,b)
  for (const value of rules.removed) field('Access','Removed request rule',value,'—')
  for (const value of rules.added) field('Access','Added request rule','—',value)
  field('Skills','Agent skill scope',a.skill_scope,b.skill_scope)
  for (const skill of skillDelta(a,b)) field('Skills',skill.kind,skill.before,skill.after)
  const hidden = hiddenChanges(a,b)
  if (hidden) field('Additional','Other runtime settings','Values hidden',hidden+(hidden===1?' field changed':' fields changed'))
  return changes
}

export function cohort(rows:SessionView[], record:AgentRecord, now:number, days:number) {
  const selected = rows.filter(s => {
    const time = Date.parse(s.created_at)
    return s.agent === record.name && s.agent_version === record.version && time >= now-days*DAY && time <= now
  }).sort((x,y) => Date.parse(y.created_at)-Date.parse(x.created_at))
  const stats = summarize(selected)
  const failure = selected.find(s => s.status === 'failed' || s.status === 'expired')
  return {stats, latest:selected[0]?.id, failure:failure?.id}
}

export function evalMatrix(sets:EvalSet[], runs:EvalRun[], live:AgentRecord, candidate:AgentRecord, required:number) {
  return sets.filter(s => s.agent === live.name).map(set => {
    const scoped = runs.filter(r => r.agent === live.name && r.eval_id === set.id)
    const latest = (version:string) => completedRuns(scoped.filter(r => r.agent_version === version))[0]
    const a = latest(live.version), b = latest(candidate.version)
    const diff = a && b && a.id !== b.id ? compareRuns(scoped,a,b) : null
    const check = readiness(scoped,set.cases,candidate.version,required).report
    return {
      name:set.name, ready:check.ready, observed:check.observed, nightly:!!set.nightly,
      matched:diff?.matched ?? 0, points:diff?.points ?? null,
      regressions:diff?.rows.filter(r => r.outcome === 'Regressed').map(r => r.name) ?? [],
      gaps:diff ? diff.rows.length-diff.matched : null,
      mixed:check.cases.filter(c => c.mixed).length,
    }
  })
}

export function replayEvidence(runs:ShadowRun[], live:AgentRecord, candidate:AgentRecord) {
  const relevant = runs.filter(r => r.agent === live.name && r.candidate_version === candidate.version &&
    Number.isFinite(Date.parse(r.started_at)))
    .sort((a,b) => Date.parse(b.started_at)-Date.parse(a.started_at))
  // Never substitute older favorable evidence for an unfinished attempt.
  const latest = relevant[0]
  if (!latest) return null
  const pairs = latest.items.filter(i => i.baseline_version === live.version)
  return {
    complete:latest.status === 'done' && latest.total === latest.items.length,
    pairs, omitted:latest.items.length-pairs.length,
    regressed:pairs.filter(p => p.verdict === 'regressed').length,
    errors:pairs.filter(p => p.verdict === 'error').length,
    changed:pairs.filter(p => p.verdict === 'changed').length,
  }
}

export function scheduleImpact(schedules:Schedule[], agent:string, now:number) {
  const rows = schedules.filter(s => s.agent === agent)
  const enabled = rows.filter(s => s.enabled !== false && !s.stopped_reason)
  const times = enabled.map(s => Date.parse(s.next_run_at ?? '')).filter(Number.isFinite)
  const upcoming = times.filter(t => t >= now).sort((a,b) => a-b)
  return {
    total:rows.length, disabled:rows.length-enabled.length,
    unknown:enabled.length-times.length, past:times.length-upcoming.length,
    withinDay:upcoming.filter(t => t < now+DAY).length, next:upcoming[0] ?? null,
  }
}

export interface Snapshot {
  changes: Change[]
  baseline: ReturnType<typeof cohort> | null
  candidate: ReturnType<typeof cohort> | null
  evals: ReturnType<typeof evalMatrix> | null
  replay: ReturnType<typeof replayEvidence>
  schedules: ReturnType<typeof scheduleImpact> | null
  paused: boolean | null
  missing: string[]
  days: number
  required: number
}

export function reviewFindings(s:Snapshot) {
  const notes:string[] = []
  if (s.missing.length) notes.push('Unavailable sources: '+s.missing.join(', '))
  if (s.paused) notes.push('An agent or global pause is active.')
  if (s.changes.some(c => ['Access','Data','Controls'].includes(c.area)))
    notes.push('Review access, storage or control changes before switching versions.')
  if (s.changes.some(c => c.area === 'Skills'))
    notes.push('Verify exact skill versions and scope permissions on the destination runtime.')
  if (s.changes.some(c => c.area === 'Capacity' || c.field === 'Cell backend'))
    notes.push('Check sandbox sizing and available slots for both promotion and rollback.')
  if (s.changes.some(c => c.area === 'Additional'))
    notes.push('Additional runtime fields changed. Review the original deployment configuration.')
  if (!s.evals?.length) notes.push('No evaluation coverage confirmed.')
  if (s.evals?.some(e => !e.ready)) notes.push('Some candidate suites lack the required pass streak.')
  if (s.evals?.some(e => e.regressions.length)) notes.push('A matched case regressed against live.')
  if (s.evals?.some(e => !e.matched || e.gaps)) notes.push('Some cases lack a comparable baseline.')
  if (!s.replay?.complete || !s.replay.pairs.length) notes.push('No complete replay against live confirmed.')
  if (s.replay?.regressed || s.replay?.errors) notes.push('Replay regressions or errors need investigation.')
  if (s.replay?.changed) notes.push('Inspect changed replay outputs.')
  const a = s.baseline?.stats, b = s.candidate?.stats
  if (!a || !b || a.completed+a.failed < 3 || b.completed+b.failed < 3)
    notes.push('Fewer than three eligible sessions on at least one side.')
  else if (a.successRate !== null && b.successRate !== null && b.successRate < a.successRate)
    notes.push('Candidate success rate is lower in this window.')
  if (s.schedules?.withinDay) notes.push('Scheduled work is due within 24 hours.')
  return notes
}

export function releaseReport(s:Snapshot, checklist:boolean[]) {
  const {replay,schedules} = s
  return {
    schema:'sentra.release-review.v1', days:s.days, required:s.required, paused:s.paused,
    unavailable:s.missing, checklist, findings:reviewFindings(s),
    changes:s.changes.map(c => ({area:c.area,field:c.field})),
    baseline:s.baseline?.stats ?? null, candidate:s.candidate?.stats ?? null,
    evals:s.evals?.map((e,i) => ({
      ordinal:i+1, ready:e.ready, observed:e.observed, matched:e.matched, points:e.points,
      gaps:e.gaps, regressions:e.regressions.length, mixed:e.mixed, nightly:e.nightly,
    })) ?? null,
    replay:replay && {complete:replay.complete, compared:replay.pairs.length, omitted:replay.omitted,
      errors:replay.errors, changed:replay.changed, regressed:replay.regressed},
    schedules:schedules && {total:schedules.total, disabled:schedules.disabled, unknown:schedules.unknown,
      past:schedules.past, withinDay:schedules.withinDay},
  }
}
