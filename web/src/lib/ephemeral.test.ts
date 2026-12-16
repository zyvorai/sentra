// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { describe, it, expect } from 'vitest'
import { buildRequest, canSpawn, ceilings, startForm, summary } from './ephemeral'
import type { AgentManifest } from '../api/agents'

const base = { template: 't', egress_allow_hosts: ['a.io', 'b.io'], skills: ['s1'], credentials: ['KEY'], sequence: { max_tool_calls: 50, max_writes: 3 }, ttl_seconds: 600 } as AgentManifest

describe('startForm and ceilings', () => {
  it('keeps hosts and skills, gives no credentials, and takes limits from the base', () => {
    const f = startForm(base)
    expect(f).toMatchObject({ hosts: ['a.io', 'b.io'], skills: ['s1'], credentials: [], calls: '20', ttl: '300' })
    expect(ceilings(base)).toEqual({ calls: 50, ttl: 600, writes: 3 })
    expect(ceilings({ template: 't' } as AgentManifest)).toEqual({ calls: 500, ttl: 3600, writes: null })
  })
})

describe('buildRequest', () => {
  const ok = () => startForm(base)
  it('builds the request, with writes only when asked', () => {
    const r = buildRequest({ ...ok(), input: '{"q":1}', writes: '2' }, base)
    expect(r).toEqual({ request: { input: { q: 1 }, max_tool_calls: 20, ttl_seconds: 300, max_writes: 2,
      egress_allow_hosts: ['a.io', 'b.io'], credentials: [], skills: ['s1'] } })
    expect('request' in buildRequest(ok(), base) && 'max_writes' in (buildRequest(ok(), base) as { request: object }).request).toBe(false)
  })
  it('refuses what the base agent or the server would, saying the limit', () => {
    for (const [over, why] of [
      [{ input: '{' }, 'valid JSON'], [{ calls: '0' }, '1 to 50'], [{ calls: '51' }, '1 to 50'], [{ calls: '1.5' }, '1 to 50'], [{ calls: 'x' }, '1 to 50'],
      [{ ttl: '29' }, '30 to 600'], [{ ttl: '601' }, '30 to 600'],
      [{ writes: '0' }, 'at least 1'], [{ writes: '4' }, 'at most 3'], [{ writes: 'a' }, 'at least 1'],
    ] as const) {
      const r = buildRequest({ ...ok(), ...over }, base)
      expect('error' in r && r.error).toContain(why)
    }
  })
})

describe('summary and canSpawn', () => {
  it('states what the child can and cannot do', () => {
    const s = summary({ input: {}, max_tool_calls: 5, ttl_seconds: 60, egress_allow_hosts: [], credentials: [], skills: [] }).join(' ')
    expect(s).toContain('Up to 5 requests, taken from this run')
    expect(s).toContain('Cannot reach any outside host.')
    expect(s).toContain('No credentials.')
    expect(s).toContain('keeps no memory')
  })
  it('only offers it to an admin on a running, non-ephemeral run', () => {
    expect(canSpawn(true, 'running', 'triage', true)).toBe(true)
    expect(canSpawn(false, 'running', 'triage', true)).toBe(false)
    expect(canSpawn(true, 'completed', 'triage', false)).toBe(false)
    expect(canSpawn(true, 'running', 'eph-abc', true)).toBe(false)
  })
})
