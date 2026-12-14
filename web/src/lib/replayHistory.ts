// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import type { ShadowRun, ShadowItem } from '../api/agentGateway'
import { counts } from './shadow'

export function finished(item: ShadowItem) {
  return ['same', 'changed', 'improved'].includes(item.verdict)
}

function costOK(n: number) {
  return Number.isFinite(n) && n >= 0
}
export function comparable(item: ShadowItem) {
  return (
    (item.verdict === 'same' || item.verdict === 'changed') &&
    costOK(item.baseline_cost) &&
    costOK(item.candidate_cost)
  )
}

function spend(pairs: [number, number][]) {
  let before = 0,
    after = 0,
    increases = 0,
    newSpend = 0
  for (const [a, b] of pairs) {
    before += a
    after += b
    if (b > a) increases++
    if (a === 0 && b > 0) newSpend++
  }
  return {
    pairs: pairs.length,
    before,
    after,
    delta: after - before,
    ratio: before > 0 ? after / before : null,
    increases,
    newSpend,
  }
}

export function snapshot(run: ShadowRun) {
  const items = run.items
  return {
    status: run.status,
    expected: run.total,
    received: items.length,
    complete: run.status === 'done' && items.length === run.total,
    verdicts: counts(run),
    costs: spend(items.filter(comparable).map((i) => [i.baseline_cost, i.candidate_cost])),
  }
}

// Replays may sample different runs. Only pair unique original sessions,
// and never align rows by their position in the response.
function index(run: ShadowRun) {
  const map = new Map<string, ShadowItem | null>()
  for (const item of run.items) {
    const id = item.baseline_session
    map.set(id, !id || map.has(id) ? null : item)
  }
  return map
}

export type Transition = 'lost' | 'recovered' | 'bothFailed' | 'bothFinished' | 'error'
function transition(before: ShadowItem, after: ShadowItem): Transition {
  if (before.verdict === 'error' || after.verdict === 'error') return 'error'
  if (finished(before)) return finished(after) ? 'bothFinished' : 'lost'
  return finished(after) ? 'recovered' : 'bothFailed'
}

export function matchReplays(previous: ShadowRun, current: ShadowRun) {
  if (previous.agent !== current.agent || previous.id === current.id) return null
  const a = index(previous),
    b = index(current)
  const counts: Record<Transition, number> = {
    lost: 0,
    recovered: 0,
    bothFailed: 0,
    bothFinished: 0,
    error: 0,
  }
  const pairs = []
  const prices: [number, number][] = []
  for (const [key, after] of b) {
    const before = a.get(key)
    if (!before || !after || before.baseline_version !== after.baseline_version) continue
    const state = transition(before, after)
    counts[state]++
    const priced =
      state === 'bothFinished' && costOK(before.candidate_cost) && costOK(after.candidate_cost)
    if (priced) prices.push([before.candidate_cost, after.candidate_cost])
    pairs.push({ before, after, state, priced })
  }
  return {
    pairs,
    summary: {
      matched: pairs.length,
      unmatchedBefore: previous.items.length - pairs.length,
      unmatchedAfter: current.items.length - pairs.length,
      counts,
      costs: spend(prices),
    },
  }
}

export function narrow(items: ShadowItem[], filter: string, query: string) {
  const term = query.trim().toLowerCase()
  return items.filter((i) => {
    if (filter === 'increase') {
      if (!comparable(i) || i.candidate_cost <= i.baseline_cost) return false
    } else if (filter === 'unfinished') {
      if (finished(i)) return false
    } else if (filter && i.verdict !== filter) return false
    return (
      !term ||
      [i.baseline_session, i.candidate_session, i.baseline_version, i.note].some((s) =>
        s?.toLowerCase().includes(term),
      )
    )
  })
}

export function report(current: ShadowRun, previous?: ShadowRun) {
  const comparison = previous && matchReplays(previous, current)
  return {
    current: snapshot(current),
    previous: comparison && previous ? snapshot(previous) : undefined,
    comparison: comparison?.summary,
  }
}
