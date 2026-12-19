// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import type { AgentRecord } from '../api/agents'

import { defaultPolicy, dispatchSize, policyErrors, type DispatchPolicy } from './dispatchPreview.ts'

import { panel, verificationErrors, verificationSize, type Verification } from './dispatchVerification.ts'

export const limits = {
  max_rounds: ['Rounds', 32], max_sessions: ['Sessions', 128], max_messages: ['Messages', 512],
  concurrency: ['Parallel turns', 16], timeout: ['Timeout in seconds', 86400],
} as const

export type Budget = Record<keyof typeof limits, number>
export type Draft = {
  savedPins?: Record<string, string>
  members: string[]
  leader: string
  edges: string[]
  dispatch?: DispatchPolicy
  verification?: Verification
  council: boolean
  quorum: number
  revisions: number
  required: string[]
  budget: Budget
}

export const blank: Draft = {
  members: [], leader: '', edges: [], council: false, quorum: 2, revisions: 0, required: [],
  budget: { max_rounds: 8, max_sessions: 32, max_messages: 64, concurrency: 4, timeout: 300 },
}

export function network(members: string[], leader: string, mesh: boolean) {
  return members.flatMap(from => members.filter(to => from !== to && (mesh || from === leader || to === leader))
    .map(to => from + ':' + to))
}

export function preset(council: boolean): Draft {
  const members = council ? ['council-lead', 'council-capacity', 'council-risk'] : ['swarm-lead', 'swarm-copy', 'swarm-gate']
  return { ...blank, leader: members[0], members, edges: network(members, members[0], true),
    council, revisions: council ? 1 : 0, required: council ? ['council-risk'] : [],
    budget: { ...blank.budget, max_rounds: 4, max_messages: 6, max_sessions: 6, concurrency: 2 } }
}

export function dispatchPreset(): Draft {
  const members = ['dispatch-lead', 'dispatch-economy', 'dispatch-express']
  return { ...blank, leader: members[0], members, edges: network(members, members[0], true),
    dispatch: { ...defaultPolicy }, budget: { ...blank.budget, ...dispatchSize(2), concurrency: 2 } }
}

export function verifiedPreset(): Draft {
  const draft = dispatchPreset()
  const members = [...draft.members, 'dispatch-verifier']
  const verification = { ...panel(['dispatch-verifier']), required: ['dispatch-verifier'], revisions: 1 }
  return { ...draft, members, verification, edges: network(members, draft.leader, true),
    budget: { ...draft.budget, ...verificationSize(2, verification) } }
}

export function workers(draft: Draft) {
  return draft.members.filter(n => n !== draft.leader && !draft.verification?.reviewers.includes(n))
}

export function roster(draft: Draft, members: string[], leader = draft.leader): Draft {
  if (!members.includes(leader)) leader = members[0] ?? ''
  const edges = draft.edges.filter(edge => edge.split(':').every(n => members.includes(n)))
  const verification = draft.verification
  return { ...draft, members, leader, edges,
    verification: verification && panel(verification.reviewers.filter(n => n !== leader && members.includes(n)), verification),
    quorum: Math.max(2, members.length - 1),
    required: draft.required.filter(n => n !== leader && members.includes(n)) }
}

export function worstCase(draft: Draft) {
  if (draft.dispatch && draft.verification) return verificationSize(workers(draft).length, draft.verification)
  if (draft.dispatch) return dispatchSize(draft.members.length - 1)
  const cycles = draft.revisions + 1
  return { max_rounds: cycles * 2, max_sessions: draft.members.length * cycles,
    max_messages: Math.max(0, draft.members.length - 1) * (2 * cycles - 1) }
}

export function permits(agent: AgentRecord | undefined, name: string) {
  const allowed = agent?.manifest?.may_call
  return !!agent?.manifest && (allowed == null || (Array.isArray(allowed) && allowed.includes(name)))
}

function whole(n: number, floor: number, max: number) {
  return Number.isInteger(n) && n >= floor && n <= max
}

export function pinChanges(draft: Draft, inventory: AgentRecord[]) {
  const changes = []
  for (const name of draft.members) {
    const saved = draft.savedPins?.[name]
    if (typeof saved !== 'string') continue
    const matches = inventory.filter(a => a.name === name)
    if (matches.length !== 1) continue
    const { digest_sha256: live, version } = matches[0]
    if (typeof live === 'string' && /^[a-f0-9]{64}$/.test(live) && live.slice(0, 12) === version && live !== saved) {
      changes.push({ name, saved, live })
    }
  }
  return changes
}

export function buildTeam(draft: Draft, inventory: AgentRecord[]) {
  const { members, leader, required, budget, revisions, quorum } = draft
  const errors: string[] = []
  const warnings: string[] = []
  const peers = members.filter(n => n !== leader)
  if (!whole(members.length, draft.council ? 3 : 2, 16) || new Set(members).size !== members.length ||
    !members.includes(leader)) errors.push('Choose a leader and ' + (draft.council ? '2–15 reviewers.' : '1–15 peers.'))
  const ids = [...members].sort()
  const deployments = Object.fromEntries(ids.map(name => {
    const found = inventory.filter(a => a.name === name)
    const a = found[0]
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(name) || name.includes('..')) errors.push(name + ' has an invalid SDK name.')
    if (found.length !== 1 || !a.manifest || !/^[a-f0-9]{64}$/.test(a.digest_sha256) ||
        a.version !== a.digest_sha256.slice(0, 12)) {
      errors.push(name + ' needs a unique deployment with a valid version and digest.')
      return [name, '']
    }
    if (a.manifest.egress_mode !== 'deny') warnings.push(name + ' has external access or unspecified egress policy.')
    if (a.manifest.credentials?.length) warnings.push(name + ' has configured credentials.')
    return [name, a.digest_sha256]
  }))
  for (const change of pinChanges(draft, inventory)) {
    errors.push(change.name + ' has a different deployment digest. Review the change before export.')
  }
  const edges = new Set(draft.edges)
  const possible = new Set(network(ids, leader, true))
  if (edges.size !== draft.edges.length || draft.edges.some(e => !possible.has(e))) errors.push('Invalid route selection.')
  const routes = Object.fromEntries(ids.map(from => {
    const a = inventory.find(item => item.name === from)
    const recipients = ids.filter(to => edges.has(from + ':' + to))
    for (const to of recipients) {
      if (!permits(a, to)) errors.push(from + ' → ' + to + ' is unavailable under the deployed policy.')
    }
    return [from, recipients]
  }))
  for (const name of peers) {
    if (!edges.has(leader + ':' + name)) errors.push(name + ' cannot receive work from the leader.')
    if (!edges.has(name + ':' + leader)) errors.push(name + ' cannot reply to the leader.')
  }
  for (const field of Object.keys(limits) as (keyof Budget)[]) {
    const [label, maximum] = limits[field]
    if (!whole(budget[field], 1, maximum)) errors.push(label + ' must be a whole number from 1 to ' + maximum + '.')
  }
  if (draft.council) {
    if (!whole(quorum, Math.floor(peers.length / 2) + 1, peers.length)) errors.push('Choose a strict majority up to the full reviewer count.')
    if (!whole(revisions, 0, 5)) errors.push('Choose zero to five revisions.')
    if (new Set(required).size !== required.length || required.some(name => !peers.includes(name))) {
      errors.push('Only distinct reviewers can be mandatory.')
    }
    if (revisions > 0 && edges.size !== possible.size) errors.push('Revisions require all peer routes for feedback.')
  }
  const verification = draft.verification
  if (verification) {
    if (!draft.dispatch) errors.push('Verification requires dispatch mode.')
    errors.push(...verificationErrors(verification, peers, deployments))
  }
  if (draft.dispatch) {
    if (draft.council) errors.push('Choose one coordination mode.')
    if (edges.size !== possible.size) errors.push('Dispatch requires all peer routes.')
    errors.push(...policyErrors(draft.dispatch, workers(draft).length))
  }
  if (draft.council || draft.dispatch) {
    const costs = worstCase(draft)
    for (const field of Object.keys(costs) as (keyof typeof costs)[]) {
      if (budget[field] < costs[field]) errors.push(limits[field][0] + ' must cover ' + costs[field] + (draft.dispatch ? ' for dispatch.' : ' for this council.'))
    }
  } else if (budget.max_rounds < 3 || budget.max_messages < 2 || budget.max_sessions < 3) {
    warnings.push('A leader → specialist → leader exchange needs three turns and two messages.')
  }
  const policy = draft.dispatch
  const config = errors.length ? null : { leader, deployments, routes, ...budget,
    ...(policy ? { dispatch: { max_cost: policy.max_cost, max_seconds: policy.max_seconds,
      min_offers: policy.min_offers, prefer: policy.prefer,
      ...(verification ? { verification: { reviewers: [...verification.reviewers].sort(),
        required: [...verification.required].sort(), quorum: verification.quorum,
        ...(verification.revisions ? { revisions: verification.revisions } : {}) } } : {}) } } : {}),
    ...(draft.council ? { council: { quorum, revisions, must_support: [...required].sort() } } : {}) }
  return { errors, warnings, config }
}

export function recheck(draft: Draft, inventory: AgentRecord[], fresh: AgentRecord[]) {
  const first = buildTeam(draft, inventory)
  const second = buildTeam(draft, fresh)
  if (!first.config || !second.config || JSON.stringify(first) !== JSON.stringify(second)) {
    throw new Error('The deployment inventory changed. Refresh and review the team again.')
  }
  return JSON.stringify(second.config, null, 2) + '\n'
}
