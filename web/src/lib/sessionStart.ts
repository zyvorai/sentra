// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import type { AgentRecord, SessionView, StartPolicy, createSession } from '../api/agents'
import { TERMINAL } from './agentOverview'
import { parseRerunInput } from './rerun'

export type SessionRequest = Parameters<typeof createSession>[0]
export type Options = { policy: StartPolicy; ttl: string; user: string }
export const defaults: Options = { policy: 'prefer-warm', ttl: '', user: '' }
export const labels: Record<StartPolicy, string> = {
  'prefer-warm': 'Prefer warm',
  'require-warm': 'Require warm',
  'cold-only': 'Cold only',
}
export function optionProblem(agent: AgentRecord | undefined, options: Options, admin: boolean) {
  if (!agent?.manifest) return 'Agent settings are unavailable.'
  const user = options.user.trim()
  if (admin && agent.manifest.home_volume?.per_user && !user)
    return 'Enter the user ID for the per-user home volume.'
  if (admin && user && (!/^[a-z0-9][a-z0-9._-]{0,31}$/.test(user) || user.includes('..')))
    return 'Use 1–32 lowercase letters, digits, dots, underscores or hyphens. Start with a letter or digit and avoid consecutive dots.'
  if (options.policy === 'require-warm' && !agent.manifest.warm_pool_size)
    return 'This agent has no configured warm pool. Choose another start policy.'
  const ttl = options.ttl.trim()
  // Durations beyond the runtime timestamp range cannot be represented.
  if (ttl && (!/^\d+$/.test(ttl) || Number(ttl) < 1 || Number(ttl) > 8000000000000))
    return 'Enter a positive whole number of seconds up to 8000000000000.'
  return null
}

export function sessionBody(
  agent: AgentRecord,
  options: Options,
  admin: boolean,
  input?: unknown,
  rerunOf?: string,
): SessionRequest {
  const error = optionProblem(agent, options, admin)
  if (error) throw Error(error)
  return {
    agent: agent.name,
    start_policy: options.policy,
    ...(input !== undefined ? { input } : {}),
    ...(rerunOf ? { rerun_of: rerunOf } : {}),
    ...(options.ttl.trim() ? { ttl_seconds: Number(options.ttl) } : {}),
    ...(admin && options.user.trim() ? { user_id: options.user.trim() } : {}),
  }
}

export function parseInput(value: string, kind: 'json' | 'text') {
  if (!value.trim()) return { value: undefined }
  if (kind === 'text') return { value }
  return parseRerunInput(value)
}

export function occupancy(agent: AgentRecord, sessions: SessionView[], user: string) {
  const active = sessions.filter((s) => s.agent === agent.name && !TERMINAL.includes(s.status))
  const limit = agent.manifest.max_concurrent_sessions
  return {
    active: active.length,
    remaining: limit == null ? null : Math.max(0, limit - active.length),
    existing: user.trim() ? active.find((s) => s.user_id === user.trim())?.id : undefined,
  }
}

export function startFacts(s: SessionView) {
  const facts: string[] = []
  if (s.start_policy) facts.push(labels[s.start_policy])
  if (s.start_mode) facts.push(s.start_mode === 'warm' ? 'Warm start' : 'Cold start')
  if (s.startup_ms != null && Number.isFinite(s.startup_ms) && s.startup_ms >= 0)
    facts.push(s.startup_ms + ' ms startup')
  if (s.expires_at && Number.isFinite(Date.parse(s.expires_at)))
    facts.push('Expiry ' + new Date(s.expires_at).toLocaleString())
  if (s.sandbox_released) facts.push('Sandbox released')
  return facts.join(' · ')
}

// Keep a retry key in memory only for the last unresolved launch. A new
// request must not reuse it after a change to input, ownership or policy.
export function launcher(
  send: typeof createSession,
  makeId = () =>
    Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join(
      '',
    ),
) {
  let pending: { key: string; id: string } | undefined
  let flight: Promise<SessionView> | undefined
  return (body: SessionRequest, actor: string) => {
    const key = JSON.stringify([actor, body])
    if (flight)
      return key === pending?.key ? flight : Promise.reject(Error('A run is already starting.'))
    if (pending?.key !== key) pending = { key, id: makeId() }
    const request = { ...body, request_id: pending.id }
    flight = Promise.resolve()
      .then(() => send(request))
      .then((session) => {
        pending = undefined
        return session
      })
      .finally(() => {
        flight = undefined
      })
    return flight
  }
}
