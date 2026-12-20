// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import type { AgentRecord, SessionView } from '../api/agents'
import { DAY, summarize } from './agentInsights'

export interface Assumptions {
  minutes: number
  hourly: number
  charge: number
  budget: number
  deadline: number
  target: number
}

export function performance(rows: SessionView[], a: Assumptions) {
  if (!Object.values(a).every(n => Number.isFinite(n) && n >= 0 && n <= 1e9) ||
    a.deadline <= 0 || a.target > 100 || a.target <= 0) throw Error('Invalid planning inputs')
  const stats = summarize(rows)
  const cost = stats.runs * a.charge
  const hours = stats.completed * a.minutes / 60
  const net = hours * a.hourly - cost
  const onTime = rows.filter(r => {
    const elapsed = Date.parse(r.updated_at) - Date.parse(r.created_at)
    return r.status === 'completed' && elapsed >= 0 && elapsed <= a.deadline * 60000
  }).length
  const total = stats.completed + stats.failed
  const rate = total ? onTime / total : null
  // Wilson lower bound reduces the influence of small perfect samples.
  const z = 1.96
  const floor = rate === null ? null :
    (rate + z*z/(2*total) - z*Math.sqrt((rate*(1-rate) + z*z/(4*total))/total)) / (1 + z*z/total)
  return { runs: stats.runs, total, onTime, rate, floor, hours, cost, net, roi: cost ? net/cost : null,
    over: a.budget > 0 && cost > a.budget, meets: rate === null ? null : rate * 100 >= a.target }
}

export function teams(registry: AgentRecord[], sessions: SessionView[], now: number, days: number,
  agent: string, query: string, inputs: Assumptions) {
  const current = sessions.filter(r => {
    const t = Date.parse(r.created_at)
    return t >= now - days * DAY && t <= now && (!agent || agent === r.agent)
  })
  const needle = query.trim().toLowerCase()
  const groups = new Map<string, SessionView[]>()
  const versions = new Map<string, SessionView[]>()
  for (const row of current) {
    const key = JSON.stringify([row.agent, row.agent_version])
    const bucket = versions.get(key) ?? []
    bucket.push(row)
    versions.set(key, bucket)
  }
  let matched = 0
  const experts = registry.filter(r => !agent || r.name === agent).flatMap(r => {
    const m = r.manifest
    const skills = [...(m.skills ?? []), ...(m.skill_sets ?? [])]
    if (![r.name, m.department, m.owner, m.role, ...skills].some(s => s?.toLowerCase().includes(needle))) return []
    const key = JSON.stringify([r.name, r.version])
    const runs = versions.get(key) ?? []
    versions.delete(key)
    matched += runs.length
    const department = m.department || 'Unassigned'
    const list = groups.get(department) ?? []
    list.push(...runs)
    groups.set(department, list)
    return [{ agent:r.name, role:m.role, department, skills, ...performance(runs, inputs) }]
  }).sort((a,b) => (b.floor ?? -1) - (a.floor ?? -1) || a.agent.localeCompare(b.agent))
  return { experts, excluded: current.length - matched,
    departments: [...groups].map(([department, runs]) => ({ department, ...performance(runs, inputs) })) }
}
