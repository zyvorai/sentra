// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import type { EvalCaseResult, EvalRun } from '../api/agentGateway'

export const outcomes = [
  'Regressed', 'Execution error', 'Still failing', 'Recovered', 'Still passing',
  'Checks changed', 'Missing checks', 'Duplicate name', 'Added', 'Removed',
] as const
export type Outcome = typeof outcomes[number]

// A run marked done can be incomplete after a restart. Never silently
// interpret an absent result from such a run as a removed test.
export function completedRuns(runs: EvalRun[]) {
  return runs.filter(r => r.status === 'done' && r.total > 0 && r.total === r.results.length
    && Number.isFinite(Date.parse(r.started_at)))
    .sort((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at) || a.id.localeCompare(b.id))
}

export function defaultPair(runs: EvalRun[]) {
  const [candidate, ...older] = runs
  if (!candidate || !older.length) return null
  const baseline = older.find(r => r.agent_version !== candidate.agent_version) ?? older[0]
  return { candidate, baseline }
}

// Canonicalize nested json_equals values. Arrays retain ordering, while
// the order of checks does not change their combined pass condition.
function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (value && typeof value === 'object') {
    return '{' + Object.entries(value).sort(([x], [y]) => x < y ? -1 : x > y ? 1 : 0)
      .map(([key, val]) => JSON.stringify(key) + ':' + canonical(val)).join(',') + '}'
  }
  return JSON.stringify(value)
}

export function signature(result: { checks: { check: EvalCaseResult["checks"][number]["check"] }[] }) {
  return JSON.stringify(result.checks.map(({ check }) => canonical(check)).sort())
}

export function byName(run: EvalRun) {
  const map = new Map<string, EvalCaseResult | null>()
  for (const result of run.results) map.set(result.name, map.has(result.name) ? null : result)
  return map
}

type Side = EvalCaseResult | null | undefined
function classify(a: Side, b: Side): Outcome {
  if (a === null || b === null) return 'Duplicate name'
  if (!a) return 'Added'
  if (!b) return 'Removed'
  if (a.error || b.error) return 'Execution error'
  if (!a.checks.length || !b.checks.length) return 'Missing checks'
  if (signature(a) !== signature(b)) return 'Checks changed'
  if (a.passed) return b.passed ? 'Still passing' : 'Regressed'
  return b.passed ? 'Recovered' : 'Still failing'
}

function validCost(r: Side): r is EvalCaseResult {
  return !!r && !r.error && Number.isFinite(r.cost) && r.cost >= 0
}

function duration(run: EvalRun) {
  const ms = Date.parse(run.finished_at ?? '') - Date.parse(run.started_at)
  return Number.isFinite(ms) && ms >= 0 ? ms : null
}

function stats(run: EvalRun) {
  return {
    id: run.id, version: run.agent_version, started: run.started_at,
    durationMs: duration(run), total: run.total,
    passed: run.results.filter(r => r.passed && !r.error).length,
    errors: run.results.filter(r => r.error).length,
    costUsd: run.results.every(validCost) ? run.results.reduce((n, r) => n + r.cost, 0) : null,
  }
}

export function compareRuns(runs: EvalRun[], baseline: EvalRun, candidate: EvalRun) {
  if (baseline.id === candidate.id || baseline.eval_id !== candidate.eval_id || baseline.agent !== candidate.agent
    || completedRuns([baseline, candidate]).length !== 2) throw new Error('Select two complete runs of the same eval.')
  const left = byName(baseline)
  const right = byName(candidate)
  const history = completedRuns(runs).filter(r => r.eval_id === candidate.eval_id && r.agent === candidate.agent
    && r.agent_version === candidate.agent_version && Date.parse(r.started_at) <= Date.parse(candidate.started_at)
    && r.id !== candidate.id).slice(0, 9).map(byName)
  const rows = [...new Set([...right.keys(), ...left.keys()])].map(name => {
    const before = left.get(name)
    const after = right.get(name)
    const outcome = classify(before, after)
    const comparable = ['Regressed', 'Recovered', 'Still failing', 'Still passing'].includes(outcome)
    const samples: boolean[] = []
    if (after && !after.error && after.checks.length) {
      const target = signature(after)
      for (const source of [right, ...history]) {
        const item = source.get(name)
        if (item && !item.error && signature(item) === target) samples.push(item.passed)
      }
    }
    const mixed = samples.includes(true) && samples.includes(false)
    const delta = comparable && validCost(before) && validCost(after) ? after.cost - before.cost : null
    return { name, outcome, before, after, comparable, samples, mixed, delta }
  }).sort((a, b) => outcomes.indexOf(a.outcome) - outcomes.indexOf(b.outcome) || a.name.localeCompare(b.name))
  const matched = rows.filter(r => r.comparable)
  const change = matched.reduce((n, r) => n + Number(r.after!.passed) - Number(r.before!.passed), 0)
  return {
    evalId: candidate.eval_id, agent: candidate.agent,
    baseline: stats(baseline), candidate: stats(candidate), rows,
    matched: matched.length,
    points: matched.length ? 100 * change / matched.length : null,
    costDelta: matched.length && matched.every(r => r.delta !== null)
      ? matched.reduce((n, r) => n + r.delta!, 0) : null,
  }
}

export type Comparison = ReturnType<typeof compareRuns>
export type ComparisonRow = Comparison['rows'][number]

// Allowlist the export. Check parameters, judge explanations, session IDs
// and error text can contain private material.
export function reportFor({ rows, ...summary }: Comparison) {
  function status(side: Side) {
    if (side === null) return 'ambiguous'
    if (!side) return 'absent'
    return side.error ? 'error' : side.passed ? 'passed' : 'failed'
  }
  return {
    schema: 'sentra.eval-comparison.v1',
    ...summary,
    cases: rows.map(r => ({
      name: r.name, outcome: r.outcome, baseline: status(r.before), candidate: status(r.after),
      matchedCostDeltaUsd: r.delta, mixed: r.mixed, recentPassesNewestFirst: r.samples,
    })),
  }
}
