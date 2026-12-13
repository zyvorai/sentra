// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import type { DiffRow } from './runCompare'
import type { TraceStep } from './runTrace'

export const filters = {
  all: 'All steps', changed: 'Any change', structure: 'Added or removed',
  outcome: 'Outcome changed', adverse: 'New failures or denials',
  slower: 'Slower', tokens: 'More tokens', target: 'Model or host changed',
}

function difference(a?: number, b?: number) {
  return a === undefined || b === undefined || a < 0 || b < 0 ? null : b - a
}

function tokenDelta(a: TraceStep, b: TraceStep) {
  const prompt = difference(a.promptTokens, b.promptTokens)
  const completion = difference(a.completionTokens, b.completionTokens)
  if (prompt === null && completion === null) return null
  // Compare only when the same components were reported on both sides.
  if (prompt === null && (a.promptTokens !== undefined || b.promptTokens !== undefined)) return null
  if (completion === null && (a.completionTokens !== undefined || b.completionTokens !== undefined)) return null
  return (prompt ?? 0) + (completion ?? 0)
}

export function describeChange(row: DiffRow, index: number) {
  const { a, b } = row
  const latency = difference(a?.durationMs, b?.durationMs)
  const tokens = a && b ? tokenDelta(a,b) : null
  const outcome = !!a && !!b && a.outcome !== b.outcome
  const adverse = !!b && (b.outcome === 'failed' || b.outcome === 'denied') &&
    a?.outcome !== 'failed' && a?.outcome !== 'denied'
  const target = !!a && !!b && (a.model !== b.model || a.host !== b.host)
  const structure = row.kind !== 'same'
  const changed = structure || outcome || target || !!latency || !!tokens
  return { row, index, latency, tokens, flags: {
    all: true, changed, outcome, adverse, target, structure,
    slower: (latency ?? 0) > 0, tokens: (tokens ?? 0) > 0,
  } }
}

export type Change = ReturnType<typeof describeChange>
export type Order = 'trace' | 'latency' | 'tokens'

export function selectChanges(rows: Change[], filter: keyof typeof filters, order: Order, search: string) {
  const query = search.trim().toLowerCase()
  const selected = rows.filter(({ flags, row }) => flags[filter] && (!query ||
    [row.a,row.b].some(s => s && [s.action,s.subject,s.host,s.model].some(v => v?.toLowerCase().includes(query)))))
  if (order !== 'trace') selected.sort((a,b) =>
    (b[order] ?? -Infinity) - (a[order] ?? -Infinity) || a.index - b.index)
  return selected
}

// Deliberately exclude action names, targets, sequence IDs and audit payloads.
export function changeReport(rows: Change[], limited: boolean) {
  return {
    schema: 'sentra.step-changes.v1', possiblyTruncated: limited,
    steps: rows.map(({ row, index, latency, tokens, flags }) => ({
      position: index + 1, alignment: row.kind, before: row.a?.outcome ?? null,
      after: row.b?.outcome ?? null, latencyDeltaMs: latency, tokenDelta: tokens,
      targetChanged: flags.target,
    })),
  }
}
