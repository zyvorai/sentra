// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import type { AgentRecord } from '../api/agents'

export type MemberState = 'ready' | 'reconciling' | 'claiming'
export interface Member {
  sandbox_id: string
  agent: string
  agent_version: string
  state: MemberState
  updated_at: string
  claimed_by?: string | null
}
export interface Pool {
  agent: string
  agent_version: string
  desired: number
  ready: number
  reconciling: number
  claiming: number
  sandboxes: Member[]
}
export type Result = { name: string; at: number; pool: Pool | null }

export function consistent(pool: Pool, name: string) {
  if (pool.agent !== name || !pool.agent_version || !Array.isArray(pool.sandboxes)) return false
  if (
    ![pool.desired, pool.ready, pool.reconciling, pool.claiming].every(
      (n) => Number.isSafeInteger(n) && n >= 0,
    )
  )
    return false
  const seen = new Set<string>()
  const counts = { ready: 0, claiming: 0, reconciling: 0 }
  for (const m of pool.sandboxes) {
    if (
      !m.sandbox_id ||
      seen.has(m.sandbox_id) ||
      m.agent !== name ||
      m.agent_version !== pool.agent_version ||
      !Object.hasOwn(counts, m.state)
    )
      return false
    seen.add(m.sandbox_id)
    counts[m.state]++
  }
  return (
    counts.ready === pool.ready &&
    counts.claiming === pool.claiming &&
    counts.reconciling === pool.reconciling
  )
}

// Keep successful snapshots when a different agent fails. On cancellation
// discard outstanding responses and leave completed rows visible.
export async function scan(
  names: string[],
  signal: AbortSignal,
  load: (name: string, signal: AbortSignal) => Promise<Pool>,
  receive: (r: Result) => void,
) {
  const pending = [...new Set(names)]
  let index = 0
  async function worker() {
    while (index < pending.length && !signal.aborted) {
      const name = pending[index++]
      let pool: Pool | null = null
      try {
        const value = await load(name, signal)
        if (consistent(value, name)) pool = value
      } catch {
        /* Per-agent failure. The operator can retry just these rows. */
      }
      if (!signal.aborted) receive({ name, pool, at: Date.now() })
    }
  }
  await Promise.all(Array.from({ length: Math.min(pending.length, 4) }, worker))
}

export function measure(result: Result, agent: AgentRecord, minutes: number, burst: number) {
  const { pool, at } = result
  if (!pool) return null
  const members = pool.sandboxes.map((m) => {
    const elapsed = at - Date.parse(m.updated_at)
    const age = Number.isFinite(elapsed) && elapsed >= 0 ? Math.floor(elapsed / 60000) : null
    return { ...m, age, slow: m.state !== 'ready' && age !== null && age >= minutes }
  })
  const drift =
    pool.agent_version !== agent.version || pool.desired !== (agent.manifest.warm_pool_size ?? 0)
  const shortage = Math.max(0, pool.desired - pool.ready)
  const surplus = Math.max(0, pool.ready - pool.desired)
  const slow = members.filter((m) => m.slow).length
  const unknown = members.filter((m) => m.age === null).length
  const cap = agent.manifest.max_concurrent_sessions
  // Capacity is a hypothetical idle-agent burst. An old manifest cannot
  // supply a concurrency limit for a newly promoted version.
  const admitted = drift ? null : cap && cap > 0 ? Math.min(cap, burst) : burst
  const warm = admitted === null ? null : Math.min(admitted, pool.ready)
  const cold = admitted === null ? null : Math.max(0, admitted - pool.ready)
  const excess = admitted === null ? null : burst - admitted
  return { pool, at, members, drift, shortage, surplus, slow, unknown, warm, cold, excess }
}
export type Measurement = NonNullable<ReturnType<typeof measure>>

export function summary(rows: Measurement[]) {
  const totals = {
    observed: rows.length,
    desired: 0,
    ready: 0,
    shortage: 0,
    surplus: 0,
    reconciling: 0,
    claiming: 0,
    slow: 0,
    unknown: 0,
    drift: 0,
    warm: 0,
    cold: 0,
    excess: 0,
  }
  for (const row of rows) {
    for (const k of ['ready', 'desired', 'reconciling', 'claiming'] as const) totals[k] += row.pool[k]
    for (const k of ['shortage', 'surplus', 'slow', 'unknown'] as const) totals[k] += row[k]
    totals.drift += Number(row.drift)
    totals.warm += row.warm ?? 0
    totals.cold += row.cold ?? 0
    totals.excess += row.excess ?? 0
  }
  return totals
}

export function selectAgents(agents: AgentRecord[], query: string, configured: boolean) {
  const term = query.trim().toLowerCase()
  return agents.filter(
    (a) =>
      (!configured || (a.manifest.warm_pool_size ?? 0) > 0) &&
      [a.name, a.manifest.owner].some((v) => v?.toLowerCase().includes(term)),
  )
}

export function scenario(minutes: string, burst: string) {
  if (!/^[1-9]\d{0,4}$/.test(minutes) || !/^[1-9]\d{0,4}$/.test(burst)) return null
  return { minutes: Number(minutes), burst: Number(burst) }
}
