// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import type { EvalCase, EvalCheck } from '../api/agentGateway'

export const kinds = {
  completed: 'Session completes', contains: 'Contains text', not_contains: 'Excludes text',
  matches: 'Regular expression', json_equals: 'JSON value equals', max_cost: 'Maximum cost', judge: 'Model judge',
}
type Kind = EvalCheck['kind']
const encoder = new TextEncoder()
export const size = (text: string) => encoder.encode(text).length
export const maxCases = 50
export const maxChecks = 10
export const maxImport = 2 * 1024 * 1024

export function checkProblem(check: EvalCheck): string | undefined {
  switch (check.kind) {
    case 'completed': return
    case 'contains':
    case 'not_contains':
      if (typeof check.text !== 'string' || !check.text || size(check.text) > 2000) return 'Enter 1–2,000 bytes of text.'
      return
    case 'matches':
      if (typeof check.pattern !== 'string' || size(check.pattern) > 2000) return 'Enter a pattern up to 2,000 bytes.'
      return
    case 'json_equals':
      if (typeof check.pointer !== 'string' || (check.pointer && !check.pointer.startsWith('/'))) return 'Use a JSON pointer starting with / or leave it empty.'
      if (!Object.hasOwn(check, 'value')) return 'Supply the expected JSON value.'
      return
    case 'max_cost':
      if (!Number.isFinite(check.usd) || check.usd < 0) return 'Enter a nonnegative USD limit.'
      return
    case 'judge':
      if (typeof check.rubric !== 'string' || !check.rubric.trim() || size(check.rubric) > 2000) return 'Enter a rubric of 1–2,000 bytes.'
      if (check.threshold !== undefined && (!Number.isFinite(check.threshold) || check.threshold < 0 || check.threshold > 1)) {
        return 'Enter a threshold from 0 to 1.'
      }
      return
    default: return 'Unknown check kind.'
  }
}

// Keep incomplete JSON and numeric fields as text while the user types.
export interface DraftCheck {
  kind: Kind
  text: string
  extra: string
}
export interface DraftCase {
  name: string
  input: string
  checks: DraftCheck[]
}

export function draftCheck(c: EvalCheck): DraftCheck {
  const draft = { kind: c.kind, text: '', extra: '' }
  switch (c.kind) {
    case 'completed': return draft
    case 'contains':
    case 'not_contains': return { ...draft, text: c.text }
    case 'matches': return { ...draft, text: c.pattern }
    case 'max_cost': return { ...draft, text: String(c.usd) }
    case 'json_equals': return { ...draft, text: c.pointer, extra: JSON.stringify(c.value) }
    case 'judge': return { ...draft, text: c.rubric, extra: c.threshold === undefined ? '' : String(c.threshold) }
  }
}

export function draftCase(c: EvalCase): DraftCase {
  return { name: c.name, input: JSON.stringify(c.input, null, 2) ?? '', checks: c.checks.map(draftCheck) }
}

export function parseJson(text: string): unknown {
  return JSON.parse(text, (_, value) => {
    if (typeof value === 'number' && (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)))) {
      throw new Error('Use a string for numbers outside the supported range.')
    }
    return value
  })
}

function numeric(text: string) {
  return /^(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(text.trim()) ? Number(text) : NaN
}

function toCheck({ kind, text, extra }: DraftCheck): EvalCheck {
  switch (kind) {
    case 'completed': return { kind }
    case 'contains':
    case 'not_contains': return { kind, text }
    case 'matches': return { kind, pattern: text }
    case 'json_equals': return { kind, pointer: text, value: parseJson(extra) }
    case 'max_cost': return { kind, usd: numeric(text) }
    case 'judge': return { kind, rubric: text, ...(extra.trim() ? { threshold: numeric(extra) } : {}) }
  }
}

export function compileDraft(drafts: DraftCase[]): { cases: EvalCase[] } | { error: string } {
  const cases: EvalCase[] = []
  if (!drafts.length || drafts.length > maxCases) return { error: 'Use 1–50 cases.' }
  for (const [i, draft] of drafts.entries()) {
    const at = 'Case ' + (i + 1)
    if (!draft.name.trim()) return { error: at + ' needs a name.' }
    if (!draft.checks.length || draft.checks.length > maxChecks) return { error: at + ' needs 1–10 checks.' }
    const result: EvalCase = { name: draft.name, checks: [] }
    if (draft.input.trim()) {
      try { result.input = parseJson(draft.input) }
      catch { return { error: at + ' needs valid JSON input with supported numbers.' } }
    }
    for (const [j, field] of draft.checks.entries()) {
      const prefix = at + ', check ' + (j + 1) + '. '
      let check
      try { check = toCheck(field) }
      catch { return { error: prefix + 'Enter a valid expected JSON value with supported numbers.' } }
      const problem = checkProblem(check)
      if (problem) return { error: prefix + problem }
      result.checks.push(check)
    }
    cases.push(result)
  }
  return { cases }
}

function lookup(value: unknown, pointer: string): unknown {
  if (!pointer) return value
  for (const segment of pointer.slice(1).split('/')) {
    const key = segment.replace(/~1/g, '/').replace(/~0/g, '~')
    if (Array.isArray(value) && !/^(0|[1-9]\d*)$/.test(key)) return undefined
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)) return undefined
    value = (value as Record<string, unknown>)[key]
  }
  return value
}

function same(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false
  return Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([key, v]) =>
    Object.hasOwn(b, key) && same(v, (b as Record<string, unknown>)[key]))
}

export function preview(check: EvalCheck, result: unknown, completed: boolean, cost: number): boolean | null {
  const text = result === null ? '' : typeof result === 'string' ? result : JSON.stringify(result)
  switch (check.kind) {
    case 'completed': return completed
    case 'contains': return text.includes(check.text)
    case 'not_contains': return !text.includes(check.text)
    case 'max_cost': return cost <= check.usd
    case 'json_equals': return same(lookup(result, check.pointer), check.value)
    case 'judge':
    case 'matches': return null
  }
}
