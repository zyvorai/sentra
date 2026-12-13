// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import type { UsageView } from '../api/agentGateway'
import { usageGauges, type SpendRow } from './governance'

const resources = [
  ['runs', 'max_runs_per_day'],
  ['model_calls', 'max_model_calls_per_day'],
  ['artifacts', 'max_artifacts'],
] as const

export function capacity(view: UsageView, runs: string, calls: string, artifacts: string) {
  const inputs = [runs, calls, artifacts]
  if (inputs.some(s => !/^\d+$/.test(s) || !Number.isSafeInteger(Number(s))) || Number(runs) < 1) {
    return { error: 'Use whole numbers and request at least one run.' }
  }
  const requested = Number(runs)
  const gauges = usageGauges(view)
  const factors = [1, Number(calls), Number(artifacts)]
  const rows = []
  for (const [i, [metric, limit]] of resources.entries()) {
    const { label, used, max } = gauges[i]
    const raw = view.usage?.[metric]
    const cap = view.limits?.[limit]
    if (!view.limits || typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0 ||
        (cap != null && (!Number.isSafeInteger(cap) || cap < 0))) {
      return { error: 'Incomplete usage data. Refresh before estimating capacity.' }
    }
    const perRun = factors[i]
    const projected = used + requested * perRun
    if (!Number.isSafeInteger(projected)) return { error: 'These values are too large to estimate reliably.' }
    const remaining = max === null ? null : Math.max(0, max - used)
    // The runtime checks stored artifacts before admission, even for runs
    // expected to produce none. Model quota applies only at call time.
    const blocked = metric === 'artifacts' && remaining === 0
    const fits = blocked ? 0 : remaining === null || !perRun ? null : Math.floor(remaining / perRun)
    rows.push({ metric, label, used, max, projected, remaining, fits, blocked })
  }
  const finite = rows.flatMap(r => r.fits === null ? [] : [r.fits])
  const maximum = finite.length ? Math.min(...finite) : null
  const limiting = maximum === null ? [] : rows.filter(r => r.fits === maximum).map(r => r.label)
  return { requested, rows, maximum, limiting, shortfall: maximum === null ? 0 : Math.max(0, requested - maximum) }
}

export function successful(row: SpendRow) {
  return Math.max(0, row.calls - row.failed)
}

export function priced(row: SpendRow) {
  const ok = successful(row)
  if (!ok || row.cost === null) return 0
  return row.unpriced === null || row.unpriced > ok ? null : ok - row.unpriced
}

export function rate(n: number, total: number) {
  return total > 0 ? (n * 100 / total).toFixed(1) + '%' : '—'
}

export function summarize(rows: SpendRow[]) {
  let calls = 0, failed = 0, hits = 0, knownCost = 0, covered = 0, unknown = 0, tokens = 0
  for (const row of rows) {
    calls += row.calls
    failed += row.failed
    hits += row.cacheHits
    tokens += row.tokens
    const count = priced(row)
    if (count === null) unknown += successful(row)
    else covered += count
    knownCost += row.cost ?? 0
  }
  const ok = calls - failed
  return {
    calls, failed, hits, tokens, covered, unknown, ok,
    knownCost: rows.some(r => r.cost !== null) ? knownCost : null,
    complete: ok > 0 && covered === ok && !unknown,
    failureRate: rate(failed, calls), hitRate: rate(hits, calls + hits),
  }
}

export const groups = {
  all: 'All models', failed: 'With failures', missing: 'Incomplete pricing',
  tokens: 'Missing token reports', cache: 'With cache hits',
}
export const sorts = { cost: 'Recorded cost', calls: 'Calls', failed: 'Failures', latency: 'Average latency', tokens: 'Tokens', cacheHits: 'Cache hits' }

export function selectModels(rows: SpendRow[], query: string, group: keyof typeof groups, sort: keyof typeof sorts) {
  const q = query.trim().toLowerCase()
  return rows.filter(r => {
    if (![r.host, r.model].some(s => s.toLowerCase().includes(q))) return false
    switch (group) {
      case 'failed': return r.failed > 0
      case 'missing': return priced(r) !== successful(r)
      case 'tokens': return (r.unreported ?? 0) > 0
      case 'cache': return r.cacheHits > 0
      default: return true
    }
  }).sort((a,b) => (b[sort] ?? -1) - (a[sort] ?? -1) || a.host.localeCompare(b.host) || a.model.localeCompare(b.model))
}

export function report(rows: SpendRow[], currency: string | null, fetchedAt: string) {
  return {
    schema: 'sentra.model-usage.v1', scope: 'filtered retained model activity excluding judge calls',
    fetchedAt, currency, totals: summarize(rows),
    items: rows.map(r => ({
      endpoint: r.host, model: r.model, calls: r.calls, failures: r.failed, tokens: r.tokens,
      tokensUnreported: r.unreported, averageLatencyMs: r.latency, pricedCalls: priced(r),
      recordedCost: r.cost, cacheHits: r.cacheHits, reportedSavings: r.saved,
    })),
  }
}
