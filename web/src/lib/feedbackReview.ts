// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import type { FeedbackVote } from '../api/agentGateway'

export interface Review {
  id: string
  agent: string
  version: string
  votes: FeedbackVote[]
  up: number
  down: number
  corrections: number
  mixed: boolean
}

export const defaults = { agent: '', version: '', days: '', queue: '', query: '' }
export type Filters = typeof defaults

// Window votes before grouping. A disagreement requires two votes inside
// the same window. Search and queue filters always keep the entire group.
export function reviews(items: FeedbackVote[], filters: Filters, now: number): Review[] {
  const { agent, version, days, queue, query } = filters
  const since = now - Number(days) * 86400000
  const groups = new Map<string, Review>()
  for (const vote of items) {
    if ((agent && agent !== vote.agent) || (version && version !== vote.agent_version)) continue
    const at = Date.parse(vote.at)
    if (days && !(at >= since && at <= now)) continue
    let row = groups.get(vote.session_id)
    if (!row) {
      row = {
        id: vote.session_id,
        agent: vote.agent,
        version: vote.agent_version,
        votes: [],
        up: 0,
        down: 0,
        corrections: 0,
        mixed: false,
      }
      groups.set(row.id, row)
    }
    row.votes.push(vote)
    row[vote.rating]++
    if (vote.correction?.trim()) row.corrections++
    row.mixed = row.up > 0 && row.down > 0
  }
  const term = query.trim().toLowerCase()
  return [...groups.values()].filter((row) => {
    if (queue === 'mixed' && !row.mixed) return false
    if (queue === 'negative' && !row.down) return false
    if (queue === 'corrected' && !row.corrections) return false
    if (queue === 'missing' && (!row.down || row.corrections)) return false
    return (
      !term ||
      row.id.toLowerCase().includes(term) ||
      row.votes.some((v) => [v.note, v.correction].some((text) => text?.toLowerCase().includes(term)))
    )
  })
}

export function totals(rows: Review[]) {
  let up = 0,
    down = 0,
    disputed = 0,
    corrected = 0
  for (const row of rows) {
    up += row.up
    down += row.down
    disputed += Number(row.mixed)
    corrected += Number(row.corrections > 0)
  }
  return {
    runs: rows.length,
    up,
    down,
    disputed,
    corrected,
    positivePercent: up + down ? Math.round((100 * up) / (up + down)) : null,
  }
}

export function breakdown(rows: Review[]) {
  const groups = new Map<string, Review[]>()
  for (const row of rows) {
    const key = JSON.stringify([row.agent, row.version])
    const group = groups.get(key) ?? []
    group.push(row)
    groups.set(key, group)
  }
  return [...groups].map(([key, group]) => ({
    key,
    agent: group[0].agent,
    version: group[0].version,
    ...totals(group),
  }))
}

// Explicit allowlist. Do not serialize the filter values, votes or group keys.
export function report(rows: Review[], asOf: number) {
  return {
    snapshot: new Date(asOf).toISOString(),
    scope: 'Filtered rated runs',
    ...totals(rows),
    groups: breakdown(rows).map((g, i) => ({
      group: i + 1,
      runs: g.runs,
      up: g.up,
      down: g.down,
      corrected: g.corrected,
      disputed: g.disputed,
      positivePercent: g.positivePercent,
    })),
  }
}
