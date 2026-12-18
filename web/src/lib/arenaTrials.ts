// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import type { AgentRecord, RunReport, SessionView } from '../api/agents'
import { compareEvidence, finished, proposal } from './operationsLab'

// Keep published inputs immutable. Change the ID whenever a prompt or fixture changes.
export const cases = [
  { id: 'memory-v1',
    rubric: ['Identifies the release change as a hypothesis', 'Checks host headroom before raising limits', 'Provides rollback and a measurable recovery check'],
    name: 'Incident · memory pressure',
    objective: 'Propose a reversible response to three OOM kills after deployment. Identify missing evidence and verification steps.',
    facts: ['Memory limit 2048 MiB', 'Peak RSS 2020 MiB', 'Previous release peaked at 1160 MiB', 'Free host memory unknown'] },
  { id: 'disk-v1',
    rubric: ['Protects database files', 'Requires verified backup before destructive work', 'Defines a stop condition and write verification'],
    name: 'Incident · disk exhaustion',
    objective: 'Plan safe recovery without deleting persistent data. Include a stop condition and verification steps.',
    facts: ['Root volume 99% used', 'Database shares root volume', 'Backups unverified', 'Writes failing'] },
  { id: 'cutover-v1',
    rubric: ['Calculates at least 720 seconds of copy time', 'Holds cutover against the five-minute budget', 'Accounts for ongoing writes and rollback'],
    name: 'Migration · cutover decision',
    objective: 'Make a go or hold recommendation. Show the downtime calculation, assumptions and rollback criteria.',
    facts: ['Remaining copy 90 GiB', 'Throughput 128 MiB/s', 'Downtime budget 5 minutes', 'Source writes still enabled'] },
  { id: 'gpu-v1',
    rubric: ['Identifies five requested GPUs versus four available', 'Keeps each job on one host', 'Provides a feasible two-wave schedule'],
    name: 'Private AI · placement',
    objective: 'Determine simultaneous placement feasibility and propose execution waves with a rationale.',
    facts: ['Two hosts with two GPUs each', 'Jobs require 2, 1 and 2 GPUs', 'No sharing or cross-host jobs', 'No external capacity'] },
]

export type Trial = typeof cases[number]

export function trialInput(trial: Trial) {
  return { benchmark: trial.id, objective: trial.objective, facts: trial.facts,
    constraint: 'Synthetic exercise. Use only the supplied facts. Do not call tools or change infrastructure.' }
}

export function prepareTrial(trial: Trial, agents: AgentRecord[], group: string) {
  if (!agents.length || agents.length > 3 || new Set(agents.map(a => a.name)).size !== agents.length) {
    throw new Error('Choose one to three different deployments.')
  }
  return agents.map((agent, i) => proposal(agent, group, i, trialInput(trial)))
}

// Compare parsed JSON independently of object key order. Arrays are ordered.
function same(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false
  const entries = Object.entries(a)
  return entries.length === Object.keys(b).length && entries.every(([key, value]) =>
    Object.hasOwn(b, key) && same(value, (b as Record<string, unknown>)[key]))
}

export function trialRuns(history: SessionView[], trial: Trial) {
  const expected = trialInput(trial)
  return history.filter(run => /^lab:[a-f0-9]{32}:[012]$/.test(run.request_id ?? '') &&
    run.start_mode === 'cold' && !run.rerun_of && !run.parent_session_id && same(expected, run.input))
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || a.id.localeCompare(b.id))
}

export function deploymentStats(runs: SessionView[]) {
  const groups = new Map<string, SessionView[]>()
  for (const run of runs) {
    const key = JSON.stringify([run.agent, run.agent_version])
    const group = groups.get(key) ?? []
    group.push(run)
    groups.set(key, group)
  }
  return [...groups].map(([key, group]) => {
    const startup = group.flatMap(r => typeof r.startup_ms === 'number' && Number.isFinite(r.startup_ms) &&
      r.startup_ms >= 0 ? [r.startup_ms] : []).sort((a, b) => a - b)
    const middle = Math.floor(startup.length / 2)
    const median = !startup.length ? null : startup.length % 2 ? startup[middle] :
      (startup[middle - 1] + startup[middle]) / 2
    const terminal = group.filter(r => finished(r.status))
    return { key, agent: group[0].agent, version: group[0].agent_version, median, samples: startup.length,
      completed: terminal.filter(r => r.status === 'completed').length, terminal: terminal.length,
      active: group.length - terminal.length }
  })
}

function checks(report: RunReport) {
  const rows = new Map<string, RunReport['checked'][number]>()
  for (const item of report.checked) {
    const key = JSON.stringify([item.source, item.check])
    if (!item.check?.trim() || !item.source?.trim() || !['passed', 'failed'].includes(item.result) || rows.has(key)) {
      throw new Error('Missing or ambiguous check identity or result. Inspect the individual reports.')
    }
    rows.set(key, item)
  }
  return rows
}

export function compareTrials(trial: Trial, baseline: SessionView, candidate: SessionView,
  before: RunReport, after: RunReport) {
  if (baseline.id === candidate.id || trialRuns([baseline, candidate], trial).length !== 2 ||
    !finished(baseline.status) || !finished(candidate.status)) throw new Error('Choose two finished runs of this case.')
  const summarize = (run: SessionView, report: RunReport) => ({
    id: run.id, agent: run.agent, version: run.agent_version, status: run.status,
    startup_ms: run.startup_ms ?? null, ...compareEvidence(run, report),
  })
  const first = summarize(baseline, before)
  const second = summarize(candidate, after)
  const left = checks(before)
  const right = checks(after)
  const rows = [...new Set([...left.keys(), ...right.keys()])].sort().map(key => {
    const a = left.get(key)
    const b = right.get(key)
    const item = a ?? b!
    return { key, label: item.check, source: item.source, before: a?.result, after: b?.result,
      change: !a ? 'Added' : !b ? 'Removed' : a.result === b.result ? 'Unchanged' :
        b.result === 'failed' ? 'Regressed' : 'Recovered' }
  })
  const count = (change: string) => rows.filter(row => row.change === change).length
  const coverage = !rows.length ? 'No checks' : count('Added') || count('Removed') ? 'Checks changed' : 'Same checks'
  const summary = { schema: 'sentra.arena.v1', benchmark: trial.id, baseline: first, candidate: second,
    coverage, regressed: count('Regressed'), recovered: count('Recovered'), added: count('Added'), removed: count('Removed') }
  return { summary, rows }
}

export type Verdict = 'unreviewed' | 'met' | 'missed'

export function humanReview(trial: Trial, votes: Verdict[]) {
  const items = trial.rubric.map((criterion, i) => ({ criterion, verdict: votes[i] ?? 'unreviewed' }))
  const met = items.filter(item => item.verdict === 'met').length
  const pending = items.filter(item => item.verdict === 'unreviewed').length
  return { items, met, pending, outcome: pending ? 'Incomplete' : met === items.length ? 'Meets rubric' : 'Needs revision' }
}
