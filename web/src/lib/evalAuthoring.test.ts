// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { expect, it } from 'vitest'
import type { EvalCase, EvalCheck } from '../api/agentGateway'
import { compileDraft, draftCase, parseJson, preview } from './evalAuthoring'
import { parseCases } from './evals'

const checks: EvalCheck[] = [
  { kind: 'completed' },
  { kind: 'contains', text: 'invoice' },
  { kind: 'not_contains', text: 'failed' },
  { kind: 'matches', pattern: '(?i)invoice' },
  { kind: 'max_cost', usd: 0 },
  { kind: 'judge', rubric: 'Correct' },
  { kind: 'judge', rubric: 'Concise', threshold: 0 },
  { kind: 'json_equals', pointer: '/a~1b/0/~0', value: null },
]
const fixture: EvalCase = { name: 'Test', input: { array: [1, false, null, 'नमस्ते'] }, checks }
const parse = (c: unknown) => parseCases(JSON.stringify([{ name: 'T', checks: [c] }]))

it('round trips all seven check types including unset thresholds and zero values', () => {
  expect(compileDraft([draftCase(fixture)])).toEqual({ cases: [fixture] })
  expect(parseCases(JSON.stringify([fixture]))).toEqual({ cases: [fixture] })
})

it('keeps null, false and omitted input distinct', () => {
  const cases = [{ name: 'x', checks }, { ...fixture, input: null }, { ...fixture, input: false }]
  expect(compileDraft(cases.map(draftCase))).toEqual({ cases })
})

it('enforces runtime byte limits on Unicode strings', () => {
  for (const [kind, key] of [['judge', 'rubric'], ['contains', 'text'], ['not_contains', 'text'], ['matches', 'pattern']]) {
    expect(parse({ kind, [key]: 'é'.repeat(1000) })).toHaveProperty('cases')
    expect(parse({ kind, [key]: 'é'.repeat(1001) })).toHaveProperty('error')
  }
})

it('checks the 50 case and 10 check boundaries', () => {
  const full = { ...fixture, checks: Array(10).fill(checks[0]) }
  expect(parseCases(JSON.stringify(Array(50).fill(full)))).toHaveProperty('cases')
  expect(parseCases(JSON.stringify(Array(51).fill(full)))).toHaveProperty('error')
  expect(compileDraft(Array(51).fill(draftCase(full)))).toHaveProperty('error')
  expect(parseCases(JSON.stringify([{ ...fixture, checks: Array(11).fill(checks[0]) }]))).toHaveProperty('error')
})

it('rejects invalid check parameters with locations', () => {
  for (const check of [
    { kind: 'judge', rubric: ' ' }, { kind: 'judge', rubric: 'ok', threshold: 1.1 },
    { kind: 'judge', rubric: 'ok', threshold: null }, { kind: 'contains', text: '' },
    { kind: 'max_cost', usd: '3' }, { kind: 'max_cost', usd: -1 },
    { kind: 'json_equals', pointer: '' }, { kind: 'json_equals', pointer: 'a', value: 0 },
    { kind: 'matches' },
  ]) expect(parse(check)).toMatchObject({ error: expect.stringContaining('Case 1, check 1') })
})

it('preserves incomplete edits while disallowing submission', () => {
  const draft = draftCase(fixture)
  draft.checks[4].text = ''
  expect(compileDraft([draft])).toHaveProperty('error')
  draft.checks[4].text = '0.5'
  draft.checks[7].extra = '{'
  expect(compileDraft([draft])).toHaveProperty('error')
  expect(draft.checks[7].extra).toBe('{')
  draft.checks[7].extra = 'null'
  expect(compileDraft([draft])).toHaveProperty('cases')
  draft.input = '['
  expect(compileDraft([draft])).toHaveProperty('error')
})

it('rejects numbers that JSON conversion would silently change', () => {
  expect(() => parseJson('1e900')).toThrow()
  expect(() => parseJson('9007199254740993')).toThrow()
})

it('previews completed, cost boundaries and case-sensitive text checks', () => {
  expect(preview(checks[0], null, false, 0)).toBe(false)
  expect(preview(checks[1], 'Invoice', true, 0)).toBe(false)
  expect(preview(checks[1], { invoice: true }, true, 0)).toBe(true)
  expect(preview(checks[2], null, true, 0)).toBe(true)
  expect(preview(checks[4], null, true, 0)).toBe(true)
  expect(preview(checks[4], null, true, 0.01)).toBe(false)
})

it('resolves escaped pointer tokens, null, missing keys and strict array indices', () => {
  const value = { 'a/b': [{ '~': null }] }
  expect(preview(checks[7], value, true, 0)).toBe(true)
  expect(preview(checks[7], {}, true, 0)).toBe(false)
  for (const pointer of ['/length', '/00', '/constructor', '/toString']) {
    expect(preview({ kind: 'json_equals', pointer, value: 1 }, [1], true, 0)).toBe(false)
  }
  expect(preview({ kind: 'json_equals', pointer: '', value: { x: [1], a: 2 } }, { a: 2, x: [1] }, true, 0)).toBe(true)
})

it('defers regex and judge checks without executing them', () => {
  expect(preview(checks[3], 'invoice', true, 0)).toBeNull()
  expect(preview(checks[5], 'ok', true, 0)).toBeNull()
})
