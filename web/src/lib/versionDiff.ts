// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import type { EvalRun } from '../api/agentGateway'
import type { AgentManifest, AgentRecord } from '../api/agents'
import { passRate } from './evals'

export interface FieldChange {
  /** The manifest field, as written in the manifest. */
  field: string
  before: string
  after: string
}

/** Shown in place of a value that is not set. */
export const UNSET = 'not set'

/** A short, stable text for one manifest value: lists in order, objects as JSON with sorted keys. */
export function show(value: unknown): string {
  if (value === undefined || value === null) return UNSET
  if (Array.isArray(value)) return value.length === 0 ? '(empty)' : value.map(show).join(', ')
  if (typeof value === 'object') return JSON.stringify(sorted(value))
  return String(value)
}

function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, sorted(v)]),
    )
  }
  return value
}

/** What differs between two manifests, one entry per top-level field, in field-name order. Equal values are left out. */
export function diffManifest(before: AgentManifest, after: AgentManifest): FieldChange[] {
  const a = before as unknown as Record<string, unknown>
  const b = after as unknown as Record<string, unknown>
  const fields = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()
  const out: FieldChange[] = []
  for (const field of fields) {
    const x = show(a[field])
    const y = show(b[field])
    if (x !== y) out.push({ field, before: x, after: y })
  }
  return out
}

/** The version deployed just before `version`, or null for the first one. `items` may be in any order. */
export function previousVersion(items: AgentRecord[], version: string): AgentRecord | null {
  const byAge = [...items].sort((p, q) => Date.parse(p.created_at) - Date.parse(q.created_at))
  const at = byAge.findIndex((v) => v.version === version)
  return at > 0 ? byAge[at - 1] : null
}

export interface TrendPoint {
  version: string
  /** Pass rate, 0 to 100. */
  rate: number
  at: string
}

/** The pass rate of each version's newest finished eval, oldest version first. Versions with no eval are skipped. */
export function scoreTrend(runs: EvalRun[], agent: string, items: AgentRecord[]): TrendPoint[] {
  const newest = new Map<string, EvalRun>()
  for (const run of runs) {
    if (run.agent !== agent || run.status !== 'done') continue
    const seen = newest.get(run.agent_version)
    if (!seen || Date.parse(run.started_at) > Date.parse(seen.started_at)) newest.set(run.agent_version, run)
  }
  const out: TrendPoint[] = []
  for (const v of [...items].sort((p, q) => Date.parse(p.created_at) - Date.parse(q.created_at))) {
    const run = newest.get(v.version)
    const rate = run ? passRate(run) : null
    if (run && rate !== null) out.push({ version: v.version, rate, at: run.started_at })
  }
  return out
}
