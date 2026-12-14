// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import type { EvalSet, EvalRun } from '../api/agentGateway'
import { byName, signature } from './evalComparison'

export const reasons = {
  duplicate: 'Duplicate run ID', partial: 'Running or incomplete', date: 'Invalid date',
  changed: 'Missing, duplicate or changed cases', error: 'Execution error',
  unknown: 'Missing, zero or invalid cost', version: 'Unknown version',
}
type Reason = keyof typeof reasons

// Use integer millionths of a dollar. Reject values outside safe precision
// for the maximum supported batch rather than wrapping or reporting infinity.
const scale = 1_000_000
const maxBatch = 10000
const maxSample = Math.floor(Number.MAX_SAFE_INTEGER / maxBatch)

export function scenario(count:string, budget:string) {
  if (!/^\d{1,5}$/.test(count) || +count < 1 || +count > maxBatch ||
    !/^\d{1,8}(\.\d{1,6})?$/.test(budget)) return null
  return { count:Number(count), budget:Math.round(Number(budget)*scale) }
}

type Plan = NonNullable<ReturnType<typeof scenario>>
type Sample = { total:number; costs:number[] }

function sample(run:EvalRun, checks:Map<string,string>): Sample | Reason {
  if (!run.agent_version) return 'version'
  if (!Number.isFinite(Date.parse(run.started_at))) return 'date'
  if (run.status !== 'done' || !run.total || run.total !== run.results.length) return 'partial'
  const results = byName(run)
  if (run.total !== checks.size) return 'changed'
  let total = 0
  const costs:number[] = []
  for (const [name,expected] of checks) {
    const result = results.get(name)
    if (!result) return 'changed'
    if (result.error) return 'error'
    if (!result.checks.length || signature(result) !== expected) return 'changed'
    // The runtime falls back to zero for an absent session.result cost.
    const cost = Math.round(result.cost*scale)
    if (!Number.isFinite(result.cost) || cost <= 0 || total+cost > maxSample) return 'unknown'
    costs.push(cost)
    total += cost
  }
  return {total,costs}
}

function distribution(values:number[]) {
  const sorted = [...values].sort((a,b) => a-b)
  const nearest = (p:number) => sorted[Math.ceil(sorted.length*p)-1]
  return { median:nearest(.5), p95:nearest(.95), peak:sorted[sorted.length-1] }
}

export function estimate(set:EvalSet, runs:EvalRun[], plan:Plan) {
  const checks = new Map(set.cases.map(c => [c.name,signature({checks:c.checks.map(check => ({check}))})]))
  const scoped = runs.filter(r => r.eval_id === set.id && r.agent === set.agent)
  const ids = new Map<string,number>()
  for (const r of scoped) ids.set(r.id,(ids.get(r.id) ?? 0)+1)
  const groups = new Map<string,{samples:Sample[]; excluded:Partial<Record<Reason,number>>}>()
  for (const run of scoped) {
    const version = run.agent_version
    if (!groups.has(version)) groups.set(version,{samples:[],excluded:{}})
    const {samples,excluded} = groups.get(version)!
    const value = !run.id || ids.get(run.id)! > 1 ? 'duplicate' :
      checks.size !== set.cases.length ? 'changed' : sample(run,checks)
    if (typeof value === 'string') excluded[value] = (excluded[value] ?? 0)+1
    else samples.push(value)
  }
  return [...groups].sort(([a],[b]) => a.localeCompare(b)).map(([version,{samples,excluded}],i) => {
    const meta = {ordinal:i+1, samples:samples.length, excluded}
    if (!samples.length) return {version,meta,projection:null}
    const costs = distribution(samples.map(s => s.total))
    const batch = costs.p95*plan.count
    const cases = set.cases.map((_,j) => ({
      ordinal:j+1,...distribution(samples.map(s => s.costs[j])),
    })).sort((a,b) => b.p95-a.p95 || a.ordinal-b.ordinal)
    return {version,meta,projection:{
      ...costs, batch, remaining:plan.budget-batch,
      affordable:Math.floor(plan.budget/costs.p95), cases,
    }}
  })
}

export function costReport(plan:Plan, rows:ReturnType<typeof estimate>) {
  return {
    schema:'sentra.eval-costs.v1', unit:'microUSD', ...plan,
    versions:rows.map(({meta,projection}) => ({...meta,projection})),
  }
}
