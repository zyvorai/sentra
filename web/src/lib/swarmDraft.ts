// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { blank, limits, type Budget, type Draft } from './swarmBuilder.ts'

type Snapshot = { draft: Draft; baseline: Draft }
type History = { past: Snapshot[]; present: Snapshot; future: Snapshot[] }
export type HistoryAction = { type: 'undo' | 'redo' | 'restore' | 'reset' }
export type Action = { type: 'edit' | 'replace'; draft: Draft } | HistoryAction

export const initialHistory: History = {
  past: [], present: { draft: blank, baseline: blank }, future: [],
}

// Editor updates use immutable drafts. Never retain runtime inventory, files,
// sample quotes, vote simulations or rendered previews in editor history.
export function draftHistory(state: History, action: Action): History {
  const { past, present, future } = state
  switch (action.type) {
    case 'reset': return initialHistory
    case 'undo':
      if (!past.length) return state
      return { past: past.slice(0, -1), present: past[past.length - 1], future: [present, ...future] }
    case 'redo':
      if (!future.length) return state
      return { past: [...past, present], present: future[0], future: future.slice(1) }
    default: {
      const draft = 'draft' in action ? action.draft : present.baseline
      const baseline = action.type === 'replace' ? draft : present.baseline
      if (draft === present.draft && baseline === present.baseline) return state
      return { past: [...past.slice(-49), present], present: { draft, baseline }, future: [] }
    }
  }
}

type Group = 'Team' | 'Deployment pins' | 'Routes' | 'Approvals' | 'Dispatch' | 'Execution limits'
export type Change = {
  group: Group
  field: string
  before: string
  after: string
  highlight: boolean
}

function mode(team: Draft) {
  return team.council ? 'Council' : team.verification ? 'Verified dispatch' :
    team.dispatch ? 'Dispatch' : 'Conversation'
}

function role(team: Draft, name: string) {
  if (!team.members.includes(name)) return
  if (team.leader === name) return 'Leader'
  if (team.council || team.verification?.reviewers.includes(name)) return 'Reviewer'
  return team.dispatch ? 'Worker' : 'Peer'
}

function approvals(team: Draft) {
  if (team.council) return { quorum: team.quorum, required: team.required, revisions: team.revisions }
  return team.verification
}

type Value = number | string | undefined
const format = (value: Value) => value === undefined ? '—' : Number.isNaN(value) ? 'Unset' : String(value)
const union = (left: string[], right: string[]) => [...new Set([...left, ...right])].sort()

export function draftChanges(base: Draft, draft: Draft) {
  const changes: Change[] = []
  function add(group: Group, field: string, before: Value, after: Value, highlight = false) {
    if (!Object.is(before, after)) changes.push({ group, field, before: format(before), after: format(after), highlight })
  }
  add('Team', 'Coordination', mode(base), mode(draft), true)
  add('Team', 'Leader', base.leader || undefined, draft.leader || undefined, true)
  const members = union(base.members, draft.members)
  for (const name of members) {
    const next = role(draft, name)
    add('Team', name, role(base, name), next, next === 'Reviewer' || next === 'Leader')
  }
  for (const name of members) {
    // A pin retained for a removed agent only takes effect if it rejoins.
    if (!base.members.includes(name) || !draft.members.includes(name)) continue
    const oldPin = base.savedPins?.[name]
    const newPin = draft.savedPins?.[name]
    if (typeof oldPin === 'string' && typeof newPin === 'string') {
      add('Deployment pins', name, oldPin, newPin, true)
    }
  }
  const oldRoutes = new Set(base.edges)
  const newRoutes = new Set(draft.edges)
  for (const edge of union(base.edges, draft.edges)) {
    add('Routes', edge.replace(':', ' → '), oldRoutes.has(edge) ? 'Allowed' : 'Off',
      newRoutes.has(edge) ? 'Allowed' : 'Off', newRoutes.has(edge))
  }
  const prior = approvals(base)
  const next = approvals(draft)
  add('Approvals', 'Approvals required', prior?.quorum, next?.quorum,
    !!prior && (!next || next.quorum < prior.quorum))
  add('Approvals', 'Revision limit', prior?.revisions, next?.revisions)
  for (const name of union(prior?.required ?? [], next?.required ?? [])) {
    const mandatory = next?.required.includes(name)
    add('Approvals', name, prior?.required.includes(name) ? 'Mandatory' : role(base, name) === 'Reviewer' ? 'Optional' : undefined,
      mandatory ? 'Mandatory' : next && role(draft, name) === 'Reviewer' ? 'Optional' : undefined, !mandatory)
  }
  const left = base.dispatch
  const right = draft.dispatch
  add('Dispatch', 'Cost ceiling', left?.max_cost, right?.max_cost, !!left && !!right && right.max_cost > left.max_cost)
  add('Dispatch', 'Time ceiling (seconds)', left?.max_seconds, right?.max_seconds,
    !!left && !!right && right.max_seconds > left.max_seconds)
  add('Dispatch', 'Minimum offers', left?.min_offers, right?.min_offers,
    !!left && !!right && right.min_offers < left.min_offers)
  add('Dispatch', 'Preference', left?.prefer, right?.prefer)
  for (const key of Object.keys(limits) as (keyof Budget)[]) {
    add('Execution limits', limits[key][0], base.budget[key], draft.budget[key],
      draft.budget[key] > base.budget[key])
  }
  return changes
}

export function draftCounts(changes: Change[]) {
  const count = (group: Group) => changes.filter(c => c.group === group).length
  return { schema: 'sentra.team-changes.v1', total: changes.length,
    highlighted: changes.filter(c => c.highlight).length, team: count('Team'),
    acceptedPins: count('Deployment pins'), approvals: count('Approvals'),
    dispatch: count('Dispatch'), executionLimits: count('Execution limits'),
    routesEnabled: changes.filter(c => c.group === 'Routes' && c.after === 'Allowed').length,
    routesDisabled: changes.filter(c => c.group === 'Routes' && c.after === 'Off').length }
}
