// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { expect, it } from 'vitest'
import { spendRows } from './governance'
import { capacity, priced, rate, report, selectModels, summarize } from './usagePlan'

const view = {
  usage: { runs: 5, model_calls: 20, artifacts: 10 },
  limits: { max_runs_per_day: 10, max_model_calls_per_day: 30, max_artifacts: 20 },
}

it('finds tied limits and uses only complete runs', () => {
  const p = capacity(view, '6', '3', '3')
  expect(p.maximum).toBe(3)
  expect(p.shortfall).toBe(3)
  expect(p.limiting).toEqual(['Model calls (last 24 h)', 'Stored results'])
  expect(p.rows?.[1]).toMatchObject({ projected: 38, remaining: 10 })
})

it('allows an exact fit and distinguishes missing limits', () => {
  expect(capacity(view, '5', '2', '2')).toMatchObject({ maximum: 5, shortfall: 0 })
  expect(capacity({ ...view, limits: {} }, '100', '1', '3')).toMatchObject({ maximum: null, shortfall: 0 })
})

it('checks artifact admission even for runs producing no results', () => {
  const full = { ...view, usage: { ...view.usage, artifacts: 20 } }
  expect(capacity(full, '1', '0', '0').maximum).toBe(0)
  const over = { ...view, usage: { ...view.usage, artifacts: 30 } }
  expect(capacity(over, '1', '0', '0').rows?.[2].remaining).toBe(0)
})

it('does not apply exhausted call limits to a model-free batch', () => {
  const full = { ...view, usage: { ...view.usage, model_calls: 31 } }
  expect(capacity(full, '2', '0', '0').maximum).toBe(5)
  expect(capacity(full, '2', '1', '0').maximum).toBe(0)
})

it('declines partial metrics, invalid counts and unsafe multiplication', () => {
  for (const n of ['', '0', '-1', '2.5', '1e2', String(Number.MAX_SAFE_INTEGER)]) {
    expect(capacity(view, n, '3', '1').error).toBeTruthy()
  }
  expect(capacity({ ...view, usage: {} }, '1', '1', '1').error).toBeTruthy()
  expect(capacity({ ...view, limits: { max_runs_per_day: -1 } }, '1', '1', '1').error).toBeTruthy()
})

const { rows } = spendRows({ items: [
  { host: 'alpha', model: 'quick', calls: 10, failed: 2, calls_unpriced: 2, cost: 3, cache_hits: 5, avg_latency_ms: 120, tokens_unreported: 1 },
  { host: 'beta', model: 'slow', calls: 5, failed: 1, calls_unpriced: 0, cost: 1, avg_latency_ms: 500 },
  { host: 'gamma', model: 'free', calls: 5, cost: 0, calls_unpriced: 0 },
] })

it('counts pricing coverage on successful calls and cache hits separately', () => {
  expect(summarize(rows)).toMatchObject({
    calls: 20, failed: 3, ok: 17, covered: 15, complete: false, knownCost: 4, failureRate: '15.0%', hitRate: '20.0%',
  })
  expect(summarize(rows.slice(1)).complete).toBe(true)
  expect(summarize([rows[2]]).knownCost).toBe(0)
})

it('distinguishes missing prices and missing coverage from zero cost', () => {
  const legacy = { ...rows[0], unpriced: null }
  expect(priced(legacy)).toBeNull()
  expect(summarize([legacy])).toMatchObject({ unknown: 8, complete: false })
  expect(summarize([{ ...legacy, cost: null }])).toMatchObject({ knownCost: null, covered: 0, complete: false })
  expect(priced({ ...legacy, unpriced: 20 })).toBeNull()
})

it('avoids division by zero for idle and cache-only endpoints', () => {
  expect(rate(0,0)).toBe('—')
  expect(summarize([{ ...rows[0], calls: 0, failed: 0 }])).toMatchObject({ hitRate: '100.0%', failureRate: '—' })
})

it('filters and sorts without mutating source data', () => {
  expect(selectModels(rows, '', 'all', 'latency').map(r => r.host)).toEqual(['beta','alpha','gamma'])
  for (const filter of ['cache','tokens','missing'] as const) expect(selectModels(rows, '', filter, 'cost')).toEqual([rows[0]])
  expect(selectModels(rows, ' SLOW ', 'failed', 'tokens')).toEqual([rows[1]])
  expect(rows[0].host).toBe('alpha')
})

it('only exports the filtered data and recomputes its totals', () => {
  const snapshot = report([rows[1]], 'USD', 'now')
  expect(snapshot.totals.calls).toBe(5)
  expect(snapshot.items[0]).toMatchObject({ endpoint: 'beta', pricedCalls: 4, averageLatencyMs: 500 })
  expect(JSON.stringify(snapshot)).not.toContain('alpha')
})
