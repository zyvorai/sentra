// Copyright 2027 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { checkProblem, kinds, maxCases, maxChecks, parseJson } from './evalAuthoring'
import type { EvalCase, EvalCheck, EvalGate, EvalRun } from '../api/agentGateway'

/** Percentage points a run may trail the previous version's run by before it is called a regression. */
export const EVAL_REGRESSION_POINTS = 10

export function passRate(run: EvalRun): number | null {
  if (run.total === 0 || run.results.length === 0) return null
  return Math.round((run.results.filter((r) => r.passed).length / run.results.length) * 100)
}

export interface EvalSummary {
  latest: EvalRun | null
  /** The newest finished run against a different agent version than `latest`. */
  baseline: EvalRun | null
  rate: number | null
  /** Points lost against the baseline, when that is a regression. */
  regression: number | null
  /** Cases that passed on the baseline and fail now. */
  newlyFailing: string[]
}

/** Summarise one eval's runs (any order): its latest run and how it compares with the previous version. */
export function summarizeEval(runs: EvalRun[]): EvalSummary {
  const byNewest = [...runs].sort((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at))
  const latest = byNewest[0] ?? null
  if (!latest) return { latest: null, baseline: null, rate: null, regression: null, newlyFailing: [] }
  const rate = passRate(latest)
  const baseline = byNewest.find((r) => r.status === 'done' && r.agent_version !== latest.agent_version) ?? null
  const baseRate = baseline ? passRate(baseline) : null
  const drop = rate !== null && baseRate !== null ? baseRate - rate : 0
  const passedBefore = new Set(baseline?.results.filter((r) => r.passed).map((r) => r.name) ?? [])
  const newlyFailing = latest.results.filter((r) => !r.passed && passedBefore.has(r.name)).map((r) => r.name)
  return {
    latest,
    baseline,
    rate,
    regression: latest.status === 'done' && drop >= EVAL_REGRESSION_POINTS ? drop : null,
    newlyFailing,
  }
}

export function checkLabel(c: EvalCheck): string {
  switch (c.kind) {
    case 'completed':
      return 'Run completes'
    case 'contains':
      return `Result contains “${c.text}”`
    case 'not_contains':
      return `Result does not contain “${c.text}”`
    case 'matches':
      return `Result matches /${c.pattern}/`
    case 'json_equals':
      return `${c.pointer || '(whole result)'} equals ${JSON.stringify(c.value)}`
    case 'max_cost':
      return `Costs at most ${c.usd}`
    case 'judge':
      return `Judged against “${c.rubric}” (at least ${Math.round((c.threshold ?? 0.7) * 100)}%)`
  }
}

export const CASES_TEMPLATE = JSON.stringify(
  [
    {
      name: 'Handles a normal request',
      input: { task: 'Summarise the attached report in one line' },
      checks: [{ kind: 'completed' }, { kind: 'not_contains', text: 'error' }, { kind: 'max_cost', usd: 0.5 }],
    },
  ],
  null,
  2,
)

const KINDS = Object.keys(kinds)

/** Parse the cases a person typed, with a message that says which case is wrong. */
export function parseCases(text: string): { cases: EvalCase[] } | { error: string } {
  let raw: unknown
  try {
    raw = parseJson(text)
  } catch (e) {
    if (e instanceof Error && !(e instanceof SyntaxError)) return { error: e.message }
    return { error: 'This is not valid JSON.' }
  }
  if (!Array.isArray(raw) || raw.length === 0) return { error: 'Give a list with at least one case.' }
  if (raw.length > maxCases) return { error: 'Use at most 50 cases.' }
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i] as Partial<EvalCase> | null
    const at = `Case ${i + 1}`
    if (!c || typeof c !== 'object' || typeof c.name !== 'string' || !c.name.trim()) return { error: `${at} needs a name.` }
    if (!Array.isArray(c.checks) || c.checks.length === 0) return { error: `${at} needs at least one check.` }
    if (c.checks.length > maxChecks) return { error: at + ' allows at most 10 checks.' }
    for (const [j, k] of c.checks.entries()) {
      if (!k || typeof k.kind !== 'string' || !KINDS.includes(k.kind)) {
        return { error: `${at} has a check with an unknown kind. Use one of: ${KINDS.join(', ')}.` }
      }
      const problem = checkProblem(k)
      if (problem) return { error: at + ', check ' + (j + 1) + '. ' + problem }
    }
  }
  return { cases: raw as EvalCase[] }
}

/** The gate in the form, or what is wrong with it. An empty cost limit means none. */
export function gateOf(drop: string, cost: string, rollback: boolean, perPass = ''): { gate: EvalGate } | { error: string } {
  const points = drop.trim() === '' ? NaN : Number(drop)
  if (!Number.isFinite(points) || points < 0 || points > 100) return { error: 'The pass rate drop is 0 to 100 points.' }
  const gate: EvalGate = { max_drop: points }
  for (const [text, key] of [[cost, 'max_cost_increase'], [perPass, 'max_cost_per_pass_increase']] as const) {
    if (text.trim() === '') continue
    const percent = Number(text)
    if (!Number.isFinite(percent) || percent < 0) return { error: 'The cost rise is a percentage, zero or more.' }
    gate[key] = percent
  }
  if (rollback) gate.rollback = true
  return { gate }
}
