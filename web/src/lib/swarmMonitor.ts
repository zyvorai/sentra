// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { dispatchHistory } from './dispatchHistory'
import { councilPolicy } from './swarmCouncil'
import type { SessionView } from '../api/agents'

const name = (v: unknown): v is string => typeof v === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(v) && !v.includes('..')
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const names = (v: unknown): v is string[] =>
  Array.isArray(v) && v.length <= 16 && v.every(name) && new Set(v).size === v.length
const enc = new TextEncoder()
type Delivery = { from: string | null; origins: string[]; text: string }

function turn(run: SessionView, now: number) {
  const data = run.input
  if (!record(data) || data.protocol !== 'sentra.swarm.v1' || !name(data.agent) || data.agent !== run.agent ||
      !name(data.leader) || !name(data.run_id) || data.run_id.length > 48 ||
      typeof data.round !== 'number' || !Number.isInteger(data.round) || data.round < 1 || data.round > 32 ||
      run.request_id !== ['swarm', data.run_id, data.round, data.agent].join(':') ||
      !Array.isArray(data.messages) || !data.messages.length || data.messages.length > 16 ||
      !names(data.peers) || data.peers.length > 15 || data.peers.includes(run.agent) ||
      !run.user_id || !run.id || run.parent_session_id || run.rerun_of || run.start_policy !== 'cold-only') return
  const messages: Delivery[] = []
  for (const item of data.messages) {
    if (!record(item) || !names(item.origins) || typeof item.text !== 'string' ||
        !item.text.trim() || item.text.length > 4096 || enc.encode(item.text).length > 4096) return
    if (data.round === 1) {
      if (data.agent !== data.leader || data.messages.length !== 1 || item.from !== null || item.origins.length) return
    } else if (!name(item.from) || item.from === run.agent || !item.origins.includes(item.from)) return
    messages.push({ from: item.from as string | null, origins: item.origins, text: item.text })
  }
  const ended = ['failed', 'expired', 'cancelled', 'completed'].includes(run.status)
  const state = ended ? run.status : Date.parse(run.expires_at ?? '') <= now ? 'overdue' :
    run.waiting ? 'waiting' : run.status === 'running' && now - Date.parse(run.updated_at) >= 900000 ? 'quiet' : run.status
  const council = data.council === undefined ? undefined :
    councilPolicy(data.council, data.leader, run.agent, run.agent_version, data.round)
  return { council, dispatch: data.dispatch, id: run.id, owner: run.user_id, runId: data.run_id, leader: data.leader,
    hasState: data.state != null, round: data.round, agent: run.agent, version: run.agent_version, peers: data.peers, messages,
    updated: Date.parse(run.updated_at) || 0, state, ended }
}
type Turn = NonNullable<ReturnType<typeof turn>>

function describe(key: string, turns: Turn[]) {
  turns.sort((a, b) => a.round - b.round || a.agent.localeCompare(b.agent))
  const { owner, runId, leader } = turns[0]
  const rounds = new Map<number, Turn[]>()
  const routes = new Map<string, { from: string; to: string; count: number }>()
  const warnings = new Set<string>()
  const versions = new Map<string, string>()
  const policies = new Map<string, string[]>()
  const seen = new Set<string>()
  let updated = 0
  let count = 0
  for (const t of turns) {
    if (t.council === null || JSON.stringify(t.council) !== JSON.stringify(turns[0].council)) {
      warnings.add('Invalid or inconsistent council policy')
    }
    updated = Math.max(updated, t.updated)
    const batch = rounds.get(t.round) ?? []
    if (seen.has(t.id) || batch.some(b => b.agent === t.agent)) warnings.add('Duplicate session or agent turn')
    if (leader !== t.leader) warnings.add('Conflicting leaders')
    if (versions.has(t.agent) && versions.get(t.agent) !== t.version) warnings.add('Deployment version changed')
    const previous = policies.get(t.agent)
    if (previous && JSON.stringify(previous) !== JSON.stringify(t.peers)) warnings.add('Peer list changed')
    policies.set(t.agent, t.peers)
    versions.set(t.agent, t.version)
    seen.add(t.id)
    batch.push(t)
    rounds.set(t.round, batch)
    for (const message of t.messages) {
      if (!message.from) continue
      count++
      const sender = rounds.get(t.round - 1)?.find(x => x.agent === message.from)
      if (!sender) warnings.add('Prior sender missing from visible history')
      else if (sender.state !== 'completed') warnings.add('Sender has no completed turn')
      if (message.origins.some(origin => origin !== t.agent && !policies.get(origin)?.includes(t.agent))) {
        warnings.add('Route cannot be confirmed from visible peer lists')
      }
      const pair = message.from + ':' + t.agent
      const path = routes.get(pair) ?? { from: message.from, to: t.agent, count: 0 }
      path.count++
      routes.set(pair, path)
    }
  }
  const latest = turns[turns.length - 1].round
  if (rounds.size !== latest) warnings.add('Incomplete round history')
  if (turns.length > 128 || count > 512 || versions.size > 16) warnings.add('SDK limits exceeded')
  const hasDispatch = turns.some(t => t.dispatch !== undefined)
  const dispatch = hasDispatch && !warnings.size && !turns[0].council ? dispatchHistory(turns) : undefined
  if (hasDispatch && !dispatch) warnings.add('Incomplete or inconsistent dispatch history')
  const blockers = turns.filter(t => ['failed', 'expired', 'cancelled', 'waiting', 'overdue', 'quiet', 'hibernated', 'hibernating'].includes(t.state))
  const active = turns.some(t => !t.ended)
  const status = warnings.size ? 'Check history' : blockers.length ? 'Needs attention' : active ? 'In progress' : 'Turns ended'
  const candidate = (!hasDispatch || (dispatch?.stage === 'review' && !dispatch.reviewers)) && !turns[0].council && !warnings.size && !blockers.length && !active
    ? rounds.get(latest)?.find(t => t.agent === leader) : undefined
  return { key, owner, runId, leader, updated, status, blockers, latest, candidate, count, dispatch, hasDispatch,
    warnings: [...warnings], rounds: [...rounds.entries()], routes: [...routes.values()], agents: [...versions.keys()], turns }
}

export type Conversation = ReturnType<typeof describe>

export function monitor(sessions: SessionView[], now: number) {
  const groups = new Map<string, Turn[]>()
  let ignored = 0
  for (const session of sessions) {
    if (!session.request_id?.startsWith('swarm:')) continue
    const entry = turn(session, now)
    if (!entry) { ignored++; continue }
    const key = JSON.stringify([entry.owner, entry.runId])
    const group = groups.get(key) ?? []
    group.push(entry)
    groups.set(key, group)
  }
  const conversations = [...groups].map(([key, turns]) => describe(key, turns))
    .sort((a, b) => b.updated - a.updated || a.key.localeCompare(b.key))
  return { conversations, ignored }
}

export function swarmSummary(swarm: Conversation) {
  return { schema: 'sentra.swarm-monitor.v1', status: swarm.status, warnings: swarm.warnings,
    ...(swarm.dispatch ? { dispatch: { workers: swarm.dispatch.workers, reviewers: swarm.dispatch.reviewers,
      corrections: swarm.dispatch.corrections, eligible: swarm.dispatch.selection?.eligible } } : {}),
    agents: swarm.agents.length, deliveries: swarm.count, routes: swarm.routes.length,
    rounds: swarm.rounds.map(([round, batch]) => ({
      round, sessions: batch.length, completed: batch.filter(t => t.state === 'completed').length,
      attention: batch.filter(t => swarm.blockers.includes(t)).length,
      deliveries: batch.reduce((n, t) => n + t.messages.filter(m => !!m.from).length, 0),
    })) }
}
