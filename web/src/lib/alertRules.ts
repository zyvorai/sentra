// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
// Alert rules as the runtime defines them (agent-runtime/src/alerts.rs). The checks here only catch typos before a
// request is sent; the runtime validates the whole set again and its message is what the page shows on a refusal.

export type RuleKind = 'latency' | 'spend_daily' | 'spend_spike'
export type Measure = 'cost' | 'calls'

export interface AlertRule {
  name: string
  kind: RuleKind
  agent?: string | null
  threshold_ms?: number | null
  window_minutes?: number | null
  last_sessions?: number | null
  min_samples?: number | null
  amount?: number | null
  factor?: number | null
  floor?: number | null
  measure?: Measure | null
}

export interface Alert {
  id: string
  at: string
  rule: string
  kind: RuleKind
  agent: string
  window: string
  unit: string
  observed: number
  threshold: number
  basis: number
  summary: string
}

export const KIND_LABEL: Record<RuleKind, string> = {
  latency: 'Startup latency (p95)',
  spend_daily: 'Daily spend',
  spend_spike: 'Spend spike',
}
export const MAX_AMOUNT = 1e9
export const DEFAULT_MAX_RULES = 20

/** Every field as the text in its input. Empty text means "not set". */
export interface RuleForm {
  name: string
  kind: RuleKind
  agent: string
  thresholdMs: string
  windowMinutes: string
  lastSessions: string
  minSamples: string
  amount: string
  factor: string
  floor: string
  measure: Measure
}

export type FormErrors = Partial<Record<keyof RuleForm, string>>

export function emptyForm(kind: RuleKind = 'latency'): RuleForm {
  return {
    name: '',
    kind,
    agent: '',
    thresholdMs: '',
    windowMinutes: '',
    lastSessions: '',
    minSamples: '',
    amount: '',
    factor: '',
    floor: '',
    measure: 'cost',
  }
}

const text = (n: number | null | undefined) => (n === null || n === undefined ? '' : String(n))

export function ruleToForm(rule: AlertRule): RuleForm {
  return {
    name: rule.name,
    kind: rule.kind,
    agent: rule.agent ?? '',
    thresholdMs: text(rule.threshold_ms),
    windowMinutes: text(rule.window_minutes),
    lastSessions: text(rule.last_sessions),
    minSamples: text(rule.min_samples),
    amount: text(rule.amount),
    factor: text(rule.factor),
    floor: text(rule.floor),
    measure: rule.measure ?? 'cost',
  }
}

const NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/
const AGENT = /^[A-Za-z0-9._-]{1,80}$/

function whole(value: string, min: number, max: number): number | null {
  const t = value.trim()
  if (!/^\d+$/.test(t)) return null
  const n = Number(t)
  return n >= min && n <= max ? n : null
}

function decimal(value: string, min: number, max: number): number | null {
  const t = value.trim()
  if (!/^\d+(\.\d+)?$/.test(t)) return null
  const n = Number(t)
  return Number.isFinite(n) && n >= min && n <= max ? n : null
}

/**
 * Turn a form into a rule. Fields that do not belong to the rule's kind are never sent: the runtime refuses them
 * rather than ignoring them. `errors` is empty when `rule` is set.
 */
export function formToRule(f: RuleForm): { rule?: AlertRule; errors: FormErrors } {
  const errors: FormErrors = {}
  const name = f.name.trim()
  if (!NAME.test(name)) {
    errors.name = '1 to 40 characters of a-z, 0-9, - and _, starting with a letter or digit.'
  }
  const agent = f.agent.trim()
  if (agent && (!AGENT.test(agent) || agent === '.' || agent === '..')) {
    errors.agent = 'Use letters, digits, . _ and - (up to 80), or leave empty for every agent.'
  }
  const rule: AlertRule = { name, kind: f.kind }
  if (agent) rule.agent = agent
  if (f.kind === 'latency') {
    const threshold = whole(f.thresholdMs, 1, 3_600_000)
    if (threshold === null) errors.thresholdMs = 'Whole milliseconds, 1 to 3600000.'
    else rule.threshold_ms = threshold
    const window = f.windowMinutes.trim() === '' ? undefined : whole(f.windowMinutes, 5, 10_080)
    if (window === null) errors.windowMinutes = 'Whole minutes, 5 to 10080 (default 60).'
    else if (window !== undefined) rule.window_minutes = window
    const min = f.minSamples.trim() === '' ? undefined : whole(f.minSamples, 5, 500)
    if (min === null) errors.minSamples = 'Whole number, 5 to 500 (default 10).'
    else if (min !== undefined) rule.min_samples = min
    const last = f.lastSessions.trim() === '' ? undefined : whole(f.lastSessions, 10, 500)
    if (last === null) errors.lastSessions = 'Whole number, 10 to 500 (default 50).'
    else if (last !== undefined) rule.last_sessions = last
    if (!errors.lastSessions && !errors.minSamples && (last ?? 50) < (min ?? 10)) {
      errors.lastSessions = 'Sessions measured must be at least the minimum samples.'
    }
  } else if (f.kind === 'spend_daily') {
    const amount = decimal(f.amount, Number.MIN_VALUE, MAX_AMOUNT)
    if (amount === null || amount <= 0) errors.amount = 'A number above 0 and at most 1000000000.'
    else rule.amount = amount
    rule.measure = f.measure
  } else {
    const factor = decimal(f.factor, 1.5, 1000)
    if (factor === null) errors.factor = 'A number from 1.5 to 1000.'
    else rule.factor = factor
    const floor = decimal(f.floor, Number.MIN_VALUE, MAX_AMOUNT)
    if (floor === null || floor <= 0) errors.floor = 'A number above 0 and at most 1000000000.'
    else rule.floor = floor
    rule.measure = f.measure
  }
  return Object.keys(errors).length ? { errors } : { rule, errors }
}

/** Replace the rule at `index` (or append when `index` is null), refusing a duplicate name or too many rules. */
export function upsertRule(
  rules: AlertRule[],
  rule: AlertRule,
  index: number | null,
  max = DEFAULT_MAX_RULES,
): { rules?: AlertRule[]; error?: string } {
  if (rules.some((r, i) => i !== index && r.name === rule.name)) {
    return { error: `A rule named '${rule.name}' already exists.` }
  }
  const next = rules.slice()
  if (index === null) {
    if (next.length >= max) return { error: `At most ${max} rules.` }
    next.push(rule)
  } else {
    next[index] = rule
  }
  return { rules: next }
}

export function removeRule(rules: AlertRule[], index: number): AlertRule[] {
  return rules.filter((_, i) => i !== index)
}

const unitOf = (r: AlertRule) => (r.measure === 'calls' ? 'model calls' : 'cost')

/** One plain line for the rules table. */
export function describeRule(r: AlertRule): string {
  if (r.kind === 'latency') {
    return (
      `p95 startup above ${r.threshold_ms} ms over the last ${r.last_sessions ?? 50} sessions ` +
      `in ${r.window_minutes ?? 60} min, at least ${r.min_samples ?? 10} measured`
    )
  }
  if (r.kind === 'spend_daily') return `${unitOf(r)} today (UTC) reaches ${r.amount}`
  return `${unitOf(r)} today (UTC) is at least ${r.factor} times the 7-day average and at least ${r.floor}`
}

/** True when the rule needs prices to be evaluated. */
export const needsPrices = (r: AlertRule) => r.kind !== 'latency' && (r.measure ?? 'cost') === 'cost'

/** Observed and threshold with their unit, for the alerts list. */
export function formatValue(value: number, unit: string): string {
  const n = Number.isInteger(value) ? String(value) : value.toFixed(2)
  return unit === 'ms' ? `${n} ms` : unit === 'calls' ? `${n} calls` : n
}
