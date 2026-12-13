// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { expect, it } from 'vitest'
import type { EvalCaseResult, EvalRun } from '../api/agentGateway'
import { compareRuns, completedRuns, defaultPair, reportFor } from './evalComparison'

function item(name: string, passed = true, cost = 1): EvalCaseResult {
  return { name, passed, cost, checks: [{ check: { kind: 'completed' }, passed }] }
}
function run(n: number, results = [item('A')], version = 'v2'): EvalRun {
  return { id: String(n), agent: 'a', eval_id: 'e', started_at: new Date(n * 1000).toISOString(),
    agent_version: version, status: 'done', total: results.length, results }
}

it('prefers another version and skips partial, empty, invalid and running runs', () => {
  const old = run(1, undefined, 'v1')
  const last = run(3)
  const runs = completedRuns([run(2), old, last, run(4, []), { ...run(5), total: 2 },
    { ...run(6), status: 'running' }, { ...run(7), started_at: 'bad' }])
  expect(runs.map(r => r.id)).toEqual(['3', '2', '1'])
  expect(defaultPair(runs)).toEqual({ candidate: last, baseline: old })
  expect(defaultPair(runs.slice(0, 2))?.baseline.id).toBe('2')
  expect(defaultPair([old])).toBeNull()
})

it('rejects self comparisons, different evals, agents and partial data', () => {
  const base = run(1)
  for (const other of [base, { ...run(2), agent: 'b' }, { ...run(3), eval_id: 'other' }, { ...run(4), total: 9 }]) {
    expect(() => compareRuns([], base, other)).toThrow()
  }
})

it('compares matched cases by name regardless of order and reports suite drift', () => {
  const left = run(1, [item('A'), item('B', false), item('C'), item('D')])
  const right = run(2, [item('B'), item('A', false, 4), item('C', false), item('E', true, 90)])
  const result = compareRuns([], left, right)
  expect(result.rows.map(r => r.outcome)).toEqual(['Regressed', 'Regressed', 'Recovered', 'Added', 'Removed'])
  expect(result.matched).toBe(3)
  expect(result.points).toBeCloseTo(-100 / 3)
  expect(result.costDelta).toBe(3)
  expect(compareRuns([], right, left).costDelta).toBe(-3)
})

it('separates interrupted cases, missing checks and ambiguous names', () => {
  const a = run(1, [item('A'), item('A'), item('B'), item('C')])
  const b = run(2, [item('A'), { ...item('B', false), error: 'restart' }, { ...item('C'), checks: [] }])
  const result = compareRuns([], a, b)
  expect(result.rows.map(r => r.outcome)).toEqual(['Execution error', 'Missing checks', 'Duplicate name'])
  expect(result.points).toBeNull()
  expect(result.costDelta).toBeNull()
  expect(result.candidate.errors).toBe(1)
  expect(result.candidate.costUsd).toBeNull()
})

it('treats reordered checks and JSON keys as equivalent while detecting changed values', () => {
  const a = item('A')
  const b = item('A')
  a.checks.push({ check: { kind: 'json_equals', pointer: '', value: { b: [1], a: 2 } }, passed: true })
  b.checks.unshift({ check: { kind: 'json_equals', pointer: '', value: { a: 2, b: [1] } }, passed: true })
  const compare = () => compareRuns([], run(1, [a]), run(2, [b]))
  expect(compare().matched).toBe(1)
  b.checks[0].check = { kind: 'json_equals', pointer: '', value: { a: 2, b: [2] } }
  expect(compare().rows[0].outcome).toBe('Checks changed')
  expect(compare().matched).toBe(0)
})

it('retains real zero cost and declines unknown cost or invalid elapsed time', () => {
  const a = { ...run(1, [item('A', true, 0)]), finished_at: new Date(4000).toISOString() }
  const b = { ...run(2, [item('A', true, NaN)]), finished_at: new Date(1000).toISOString() }
  const result = compareRuns([], a, b)
  expect(result.baseline.durationMs).toBe(3000)
  expect(result.candidate.durationMs).toBeNull()
  expect(result.baseline.costUsd).toBe(0)
  expect(result.costDelta).toBeNull()
  expect(result.points).toBe(0)
})

it('bounds mixed history by candidate time and version, skipping errors and check changes', () => {
  const bad = (i: number) => run(i, [item('A', false)])
  const old = { ...bad(1), agent_version: 'older' }
  const history = [old, bad(9), run(3, [{ ...item('A', false), error: 'timeout' }]),
    run(4, [{ ...item('A', false), checks: [] }]), run(5), { ...bad(6), eval_id: 'other' }]
  const row = compareRuns(history, old, run(7)).rows[0]
  expect(row.samples).toEqual([true, true])
  expect(row.mixed).toBe(false)
  const mixed = compareRuns([...history, bad(2)], old, run(7)).rows[0]
  expect(mixed.samples).toEqual([true, true, false])
  expect(mixed.mixed).toBe(true)
  expect(compareRuns(Array.from({ length: 20 }, (_, i) => run(i)), old, run(20)).rows[0].samples).toHaveLength(10)
})

it('exports a fixed schema without rubrics, session identifiers, detail or errors', () => {
  const a = item('A')
  a.session_id = 'private-session'
  a.checks = [{ check: { kind: 'judge', rubric: 'private-rubric' }, passed: true, detail: 'private-detail' }]
  const result = reportFor(compareRuns([], run(1, [a]), run(2, [{ ...a, error: 'private-error', passed: false }])))
  expect(result.schema).toBe('sentra.eval-comparison.v1')
  expect(result.cases[0].candidate).toBe('error')
  expect(JSON.stringify(result)).not.toContain('private-')
})
