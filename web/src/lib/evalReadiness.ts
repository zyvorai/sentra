// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import type { EvalRun, EvalCase } from '../api/agentGateway'
import { byName, signature } from './evalComparison'

export const labels = {
  pass: 'Passed', fail: 'Failed', error: 'Execution error', missing: 'Missing',
  duplicate: 'Duplicate name', changed: 'Different checks', incomplete: 'Incomplete run',
  unknown: 'No checks',
}
type Signal = keyof typeof labels
type Index = ReturnType<typeof byName>

function signal(index: Index | null, name: string, expected: string): Signal {
  if (!index) return 'incomplete'
  const result = index.get(name)
  if (result === undefined) return 'missing'
  if (result === null) return 'duplicate'
  if (result.error) return 'error'
  if (!result.checks.length) return 'unknown'
  if (signature(result) !== expected) return 'changed'
  return result.passed && result.checks.every(c => c.passed) ? 'pass' : 'fail'
}

export function readiness(runs: EvalRun[], cases: EvalCase[], version: string, required: number) {
  if (!Number.isInteger(required) || required < 2 || required > 20) throw new Error('Invalid review window')
  const selected = runs.filter(r => r.agent_version === version)
  const invalidDates = selected.filter(r => !Number.isFinite(Date.parse(r.started_at))).length
  const ordered = selected.filter(r => Number.isFinite(Date.parse(r.started_at)))
    .sort((a,b) => Date.parse(b.started_at)-Date.parse(a.started_at) || a.id.localeCompare(b.id))
  const unique = new Map<string,EvalRun>()
  for (const run of ordered) if (!unique.has(run.id)) unique.set(run.id,run)
  const window = [...unique.values()].slice(0,required)
  const indexes = window.map(r => r.status === 'done' && r.total === r.results.length && r.total > 0 ? byName(r) : null)
  const names = new Set(cases.map(c => c.name))
  const duplicateCases = names.size !== cases.length
  const extra = indexes.filter(index => index && [...index.keys()].some(name => !names.has(name))).length
  const rows = cases.map(({name,checks},i) => {
    const expected = signature({ checks: checks.map(check => ({check})) })
    const history = indexes.map(index => signal(index,name,expected))
    const firstStop = history.findIndex(s => s !== 'pass')
    const streak = firstStop < 0 ? history.length : firstStop
    const passes = history.filter(s => s === 'pass').length
    const failures = history.filter(s => s === 'fail').length
    const gaps = history.length - passes - failures
    const mixed = passes > 0 && failures > 0
    const lastProblem = firstStop < 0 ? null : indexes[firstStop]?.get(name)?.session_id
    return {name, lastProblem, stats:{ ordinal:i+1, history, streak, passes, failures, gaps, mixed }}
  })
  const report = {
    schema:'sentra.eval-readiness.v1', required, observed:window.length, invalidDates,
    duplicateCases, extra, duplicateRuns:ordered.length-unique.size,
    ready: !!version && !!rows.length && !invalidDates && !duplicateCases && !extra &&
      ordered.length === unique.size && rows.every(r => r.stats.streak === required),
    cases:rows.map(r => r.stats),
  }
  return {report,rows,window}
}
