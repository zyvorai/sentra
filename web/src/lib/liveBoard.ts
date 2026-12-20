// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import type { SessionView } from '../api/agents'

export function presence(runs: SessionView[], since: number) {
  const groups = new Map<string, { agent: string; running: number; waiting: number; completed: number; failed: number }>()
  for (const r of runs) {
    const row = groups.get(r.agent) ?? { agent: r.agent, running: 0, waiting: 0, completed: 0, failed: 0 }
    if (r.status === 'running') {
      if (r.waiting) row.waiting++
      else row.running++
    } else if (Date.parse(r.updated_at) >= since) {
      if (r.status === 'completed') row.completed++
      if (r.status === 'failed' || r.status === 'expired') row.failed++
    }
    if (row.running + row.waiting + row.completed + row.failed) groups.set(r.agent, row)
  }
  return [...groups.values()].sort((a,b) => b.waiting - a.waiting || b.failed - a.failed ||
    b.running - a.running || a.agent.localeCompare(b.agent))
}

export function briefing(rows: ReturnType<typeof presence>) {
  const total = (key: 'waiting' | 'running' | 'completed' | 'failed') => rows.reduce((n,r) => n + r[key], 0)
  return 'Visible sample across ' + rows.length + ' agents. ' + total('running') + ' sessions running, ' +
    total('waiting') + ' waiting. In the past 24 hours, ' + total('completed') + ' completed and ' +
    total('failed') + ' failed or expired.'
}

export function mention(text: string, names: string[]) {
  const token = text.trim().split(/\s+/)[0]
  if (!token.startsWith('@')) return ''
  const name = token.slice(1)
  return names.includes(name) ? name : ''
}
