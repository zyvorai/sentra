// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import type { AgentManifest } from '../api/agents'
import { parseRerunInput } from './rerun'

export const MAX_CALLS = 500
export const MIN_TTL = 30
export const MAX_TTL = 3600
export const EPHEMERAL_PREFIX = 'eph-'

export interface EphemeralRequest {
  input: unknown
  max_tool_calls: number
  ttl_seconds: number
  max_writes?: number
  egress_allow_hosts: string[]
  credentials: string[]
  skills: string[]
}

export interface EphemeralForm {
  input: string
  calls: string
  ttl: string
  writes: string
  hosts: string[]
  credentials: string[]
  skills: string[]
}

/** A new form: every host and skill the base has stays on, credentials start empty (a child gets none unless named). */
export function startForm(base: AgentManifest): EphemeralForm {
  return {
    input: '{}', calls: '20', ttl: '300', writes: '',
    hosts: [...(base.egress_allow_hosts ?? [])], credentials: [], skills: [...(base.skills ?? [])],
  }
}

/** The most the base agent allows, so the form can say so before the server does. */
export function ceilings(base: AgentManifest): { calls: number; ttl: number; writes: number | null } {
  return {
    calls: Math.min(MAX_CALLS, base.sequence?.max_tool_calls ?? MAX_CALLS),
    ttl: Math.min(MAX_TTL, base.ttl_seconds ?? MAX_TTL),
    writes: base.sequence?.max_writes ?? null,
  }
}

const whole = (s: string) => /^\d+$/.test(s.trim()) ? Number(s.trim()) : NaN

/** The request, or the first thing wrong. The server checks again and also takes the calls from this run's own budget. */
export function buildRequest(f: EphemeralForm, base: AgentManifest): { request: EphemeralRequest } | { error: string } {
  const max = ceilings(base)
  const input = parseRerunInput(f.input)
  if ('error' in input) return { error: 'Input: ' + input.error }
  const calls = whole(f.calls)
  if (!Number.isInteger(calls) || calls < 1 || calls > max.calls) return { error: `Requests are a whole number from 1 to ${max.calls}.` }
  const ttl = whole(f.ttl)
  if (!Number.isInteger(ttl) || ttl < MIN_TTL || ttl > max.ttl) return { error: `Lifetime is from ${MIN_TTL} to ${max.ttl} seconds.` }
  let writes: number | undefined
  if (f.writes.trim()) {
    writes = whole(f.writes)
    if (!Number.isInteger(writes) || writes < 1) return { error: 'Writes, if limited, is a whole number of at least 1.' }
    if (max.writes !== null && writes > max.writes) return { error: `The agent allows at most ${max.writes} writes.` }
  }
  return { request: { input: input.value, max_tool_calls: calls, ttl_seconds: ttl, ...(writes === undefined ? {} : { max_writes: writes }),
    egress_allow_hosts: f.hosts, credentials: f.credentials, skills: f.skills } }
}

/** One sentence for what the child will and will not be able to do, so the person sees it before starting it. */
export function summary(r: EphemeralRequest): string[] {
  return [
    `Up to ${r.max_tool_calls} requests, taken from this run's own budget, for ${r.ttl_seconds} seconds.`,
    r.egress_allow_hosts.length ? `Can reach: ${r.egress_allow_hosts.join(', ')}.` : 'Cannot reach any outside host.',
    r.credentials.length ? `Credentials: ${r.credentials.join(', ')}.` : 'No credentials.',
    r.skills.length ? `Skills: ${r.skills.join(', ')}.` : 'No skills.',
    'Cannot call other agents and keeps no memory or files after it ends.',
  ]
}

/** Whether to offer spawning at all: an administrator, on a run that is still going, that is not itself an ephemeral agent. */
export function canSpawn(admin: boolean, status: string, agent: string, live: boolean): boolean {
  return admin && live && status === 'running' && !agent.startsWith(EPHEMERAL_PREFIX)
}
