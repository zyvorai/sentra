// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import type { SessionView } from '../api/agents'
import { TERMINAL } from './agentOverview'

export function familyLink(id: string) {
  return '/app/runs?family=' + encodeURIComponent(id)
}

export interface Branch {
  session: SessionView
  depth: number
  parent: SessionView | null
  openAfterParent: boolean
  childCount: number
}

export interface Family {
  root: SessionView
  branches: Branch[]
  issue: 'cycle' | 'missing' | null
  unresolved: number
  failures: number
  openAfterParent: number
  depth: number
  latest: number
}

const open = (s: SessionView) => !TERMINAL.includes(s.status)
const start = (s: SessionView) => Date.parse(s.created_at) || 0
const chronological = (a: SessionView, b: SessionView) => start(a) - start(b) || a.id.localeCompare(b.id)

// Break one display edge per cycle. Choose the earliest member of the
// cycle itself, never an earlier descendant. Leave input records untouched.
export function families(sessions: SessionView[]): Family[] {
  const byId = new Map(sessions.map(s => [s.id, s]))
  const ordered = [...byId.values()].sort(chronological)
  const visited = new Set<string>()
  const cuts = new Set<string>()
  for (const seed of ordered) {
    if (visited.has(seed.id)) continue
    const path: SessionView[] = []
    const indices = new Map<string, number>()
    let item: SessionView | undefined = seed
    while (item && !visited.has(item.id)) {
      const repeat = indices.get(item.id)
      if (repeat !== undefined) {
        cuts.add(path.slice(repeat).sort(chronological)[0].id)
        break
      }
      indices.set(item.id, path.length)
      path.push(item)
      item = item.parent_session_id ? byId.get(item.parent_session_id) : undefined
    }
    for (const s of path) visited.add(s.id)
  }

  const roots: SessionView[] = []
  const children = new Map<string, SessionView[]>()
  for (const s of ordered) {
    const parent = s.parent_session_id
    if (!parent || !byId.has(parent) || cuts.has(s.id)) roots.push(s)
    else {
      const list = children.get(parent) ?? []
      list.push(s)
      children.set(parent, list)
    }
  }
  return roots.map((root): Family => {
    const family: Family = {
      root, issue: cuts.has(root.id) ? 'cycle' : root.parent_session_id ? 'missing' : null,
      branches: [], unresolved: 0, failures: 0, openAfterParent: 0, depth: 0, latest: 0,
    }
    const stack: { session: SessionView; parent: SessionView | null; depth: number }[] = [
      { session: root, parent: null, depth: 0 },
    ]
    while (stack.length) {
      const branch = stack.pop()!
      const { session, parent, depth } = branch
      const kids = children.get(session.id) ?? []
      const openAfterParent = !!parent && !open(parent) && open(session)
      family.branches.push({ ...branch, openAfterParent, childCount: kids.length })
      if (openAfterParent) family.openAfterParent++
      if (open(session)) family.unresolved++
      if (session.status === 'failed' || session.status === 'expired') family.failures++
      family.latest = Math.max(family.latest, Date.parse(session.updated_at) || start(session))
      family.depth = Math.max(family.depth, depth)
      for (let i = kids.length - 1; i >= 0; i--) {
        stack.push({ session: kids[i], parent: session, depth: depth + 1 })
      }
    }
    return family
  }).sort((a,b) => b.latest - a.latest || a.root.id.localeCompare(b.root.id))
}

export const familyFilters = {
  all: 'All families', delegated: 'With delegation', failed: 'Failed or expired',
  lingering: 'Open after parent', incomplete: 'Incomplete links',
}

export function selectFamilies(groups: Family[], matches: Set<string>, mode: keyof typeof familyFilters) {
  return groups.filter(g => {
    if (!g.branches.some(b => matches.has(b.session.id))) return false
    switch (mode) {
      case 'delegated': return g.branches.length > 1 || !!g.issue
      case 'failed': return g.failures > 0
      case 'lingering': return g.openAfterParent > 0
      case 'incomplete': return !!g.issue
      default: return true
    }
  })
}

// Use half-open intervals. A session ending at the exact time another
// starts contributes no overlap. Hibernation counts as open session time.
export function timing(family: Family, now: number) {
  const edges: [number, number][] = []
  const intervals = new Map<string, { from: number; to: number }>()
  for (const { session } of family.branches) {
    const from = Date.parse(session.created_at)
    const to = open(session) ? now : Date.parse(session.updated_at)
    if (!Number.isFinite(from) || !Number.isFinite(to) || to < from || from > now) continue
    intervals.set(session.id, { from, to })
    if (from !== to) edges.push([from,1], [to,-1])
  }
  let peak = 0, active = 0, spanStart = Infinity, spanEnd = -Infinity
  for (const [,delta] of edges.sort(([a,x],[b,y]) => a-b || x-y)) {
    active += delta
    peak = Math.max(peak, active)
  }
  for (const { from, to } of intervals.values()) {
    spanStart = Math.min(spanStart, from)
    spanEnd = Math.max(spanEnd, to)
  }
  const duration = intervals.size ? spanEnd - spanStart : null
  return {
    peak, duration, omitted: family.branches.length - intervals.size,
    rows: family.branches.map(branch => {
      const interval = intervals.get(branch.session.id)
      const ms = interval ? interval.to - interval.from : null
      return {
        ...branch, ms,
        offset: interval && duration ? (interval.from - spanStart) / duration * 100 : 0,
        width: ms && duration ? ms / duration * 100 : 0,
      }
    }),
  }
}

// Ordinals keep topology useful without exporting prompts, identities,
// deployment names, timestamps, raw errors or session identifiers.
export function familyReport(family: Family, now: number) {
  const { peak, duration, omitted, rows } = timing(family, now)
  const ids = new Map(rows.map((r,i) => [r.session.id,i+1]))
  return {
    schema: 'sentra.run-family.v1', scope: 'visible sessions', issue: family.issue,
    peakOverlap: peak, spanMs: duration, omittedIntervals: omitted,
    sessions: rows.map(({ session, parent, depth, ms, openAfterParent }, i) => ({
      number: i+1, parent: parent ? ids.get(parent.id) : null, depth,
      status: session.status, durationMs: ms, openAfterParent,
    })),
  }
}
