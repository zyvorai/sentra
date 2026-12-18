// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { describe, it, expect } from 'vitest'
import {
  describeRule,
  emptyForm,
  formatValue,
  formToRule,
  needsPrices,
  removeRule,
  ruleToForm,
  upsertRule,
  type AlertRule,
} from './alertRules'

const latency: AlertRule = { name: 'slow-start', kind: 'latency', threshold_ms: 4000, window_minutes: 30 }
const daily: AlertRule = { name: 'daily', kind: 'spend_daily', amount: 25, measure: 'cost' }

describe('alert rule forms', () => {
  it('round-trips each kind without inventing fields', () => {
    expect(formToRule(ruleToForm(latency)).rule).toEqual(latency)
    expect(formToRule(ruleToForm(daily)).rule).toEqual(daily)
    const spike: AlertRule = { name: 'spike', kind: 'spend_spike', agent: 'triage', factor: 3, floor: 2.5, measure: 'calls' }
    expect(formToRule(ruleToForm(spike)).rule).toEqual(spike)
  })

  it('does not send fields that belong to another kind', () => {
    const f = { ...ruleToForm(latency), amount: '9', factor: '2', floor: '1' }
    expect(formToRule(f).rule).toEqual(latency)
    const g = { ...ruleToForm(daily), thresholdMs: '5', windowMinutes: '10' }
    expect(formToRule(g).rule).toEqual(daily)
  })

  it('checks names and agents', () => {
    const f = { ...emptyForm(), thresholdMs: '100' }
    expect(formToRule({ ...f, name: '' }).errors.name).toBeTruthy()
    expect(formToRule({ ...f, name: 'Upper' }).errors.name).toBeTruthy()
    expect(formToRule({ ...f, name: '-x' }).errors.name).toBeTruthy()
    expect(formToRule({ ...f, name: 'a'.repeat(41) }).errors.name).toBeTruthy()
    expect(formToRule({ ...f, name: 'a'.repeat(40) }).errors.name).toBeUndefined()
    expect(formToRule({ ...f, name: 'ok', agent: 'bad name' }).errors.agent).toBeTruthy()
    expect(formToRule({ ...f, name: 'ok', agent: '..' }).errors.agent).toBeTruthy()
    expect(formToRule({ ...f, name: 'ok', agent: 'invoice.check_2' }).rule?.agent).toBe('invoice.check_2')
  })

  it('applies the latency bounds and defaults', () => {
    const f = { ...emptyForm(), name: 'l', thresholdMs: '1' }
    expect(formToRule(f).rule).toEqual({ name: 'l', kind: 'latency', threshold_ms: 1 })
    expect(formToRule({ ...f, thresholdMs: '0' }).errors.thresholdMs).toBeTruthy()
    expect(formToRule({ ...f, thresholdMs: '3600001' }).errors.thresholdMs).toBeTruthy()
    expect(formToRule({ ...f, thresholdMs: '1.5' }).errors.thresholdMs).toBeTruthy()
    expect(formToRule({ ...f, windowMinutes: '4' }).errors.windowMinutes).toBeTruthy()
    expect(formToRule({ ...f, windowMinutes: '10080' }).errors.windowMinutes).toBeUndefined()
    expect(formToRule({ ...f, minSamples: '4' }).errors.minSamples).toBeTruthy()
    expect(formToRule({ ...f, lastSessions: '9' }).errors.lastSessions).toBeTruthy()
  })

  it('needs last sessions at least min samples, using the defaults when empty', () => {
    const f = { ...emptyForm(), name: 'l', thresholdMs: '10' }
    expect(formToRule({ ...f, minSamples: '60' }).errors.lastSessions).toMatch(/at least/)
    expect(formToRule({ ...f, lastSessions: '10', minSamples: '10' }).errors).toEqual({})
    expect(formToRule({ ...f, lastSessions: '20', minSamples: '30' }).errors.lastSessions).toBeTruthy()
  })

  it('checks amounts, factor and floor', () => {
    const d = { ...emptyForm('spend_daily'), name: 'd' }
    expect(formToRule({ ...d, amount: '0' }).errors.amount).toBeTruthy()
    expect(formToRule({ ...d, amount: '-1' }).errors.amount).toBeTruthy()
    expect(formToRule({ ...d, amount: '1e3' }).errors.amount).toBeTruthy()
    expect(formToRule({ ...d, amount: '1000000001' }).errors.amount).toBeTruthy()
    expect(formToRule({ ...d, amount: '0.5' }).rule).toEqual({ name: 'd', kind: 'spend_daily', amount: 0.5, measure: 'cost' })
    const s = { ...emptyForm('spend_spike'), name: 's', floor: '1' }
    expect(formToRule({ ...s, factor: '1.4' }).errors.factor).toBeTruthy()
    expect(formToRule({ ...s, factor: '1.5' }).rule?.factor).toBe(1.5)
    expect(formToRule({ ...s, factor: '1001' }).errors.factor).toBeTruthy()
    expect(formToRule({ ...s, factor: '2', floor: '0' }).errors.floor).toBeTruthy()
  })

  it('adds, replaces and removes rules and refuses duplicates and overflow', () => {
    expect(upsertRule([latency], daily, null).rules).toEqual([latency, daily])
    expect(upsertRule([latency], { ...latency, threshold_ms: 9 }, 0).rules?.[0].threshold_ms).toBe(9)
    expect(upsertRule([latency, daily], { ...daily, name: 'slow-start' }, 1).error).toMatch(/already exists/)
    expect(upsertRule([latency], latency, null).error).toMatch(/already exists/)
    const many = Array.from({ length: 3 }, (_, i) => ({ ...latency, name: `r${i}` }))
    expect(upsertRule(many, daily, null, 3).error).toMatch(/At most 3/)
    expect(removeRule([latency, daily], 0)).toEqual([daily])
  })

  it('describes rules and flags the ones that need prices', () => {
    expect(describeRule(latency)).toBe('p95 startup above 4000 ms over the last 50 sessions in 30 min, at least 10 measured')
    expect(describeRule({ ...daily, measure: 'calls' })).toBe('model calls today (UTC) reaches 25')
    expect(needsPrices(daily)).toBe(true)
    expect(needsPrices({ ...daily, measure: 'calls' })).toBe(false)
    expect(needsPrices({ name: 'x', kind: 'spend_daily', amount: 1 })).toBe(true)
    expect(needsPrices(latency)).toBe(false)
  })

  it('formats observed values with their unit', () => {
    expect(formatValue(4210, 'ms')).toBe('4210 ms')
    expect(formatValue(12, 'calls')).toBe('12 calls')
    expect(formatValue(26.5, 'cost')).toBe('26.50')
  })
})
