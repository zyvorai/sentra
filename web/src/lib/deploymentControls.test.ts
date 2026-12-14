// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { describe, it, expect } from 'vitest'
import {
  compileControls,
  controlSummary,
  coverage,
  emptyRule,
  initialControls,
  type Controls,
} from './deploymentControls'
import { reachOf, reachSummary } from './registry'
import { defaults, plan, type Deployment } from './deploymentPlan'

const host = 'docs.example'
const rule = {
  ...emptyRule,
  host,
  methods: 'get, HEAD get',
  paths: '/public/\n/reports/\n/public/',
  bytes: '500',
}
const check = (changes: Partial<Controls>) => compileControls({ ...initialControls, ...changes }, [host])
const draft: Deployment = {
  name: 'bot',
  compute: defaults,
  template: 'node',
  credentials: [],
  egressHosts: [host],
  allowPrivateNetworks: false,
  admin: true,
  perUserHome: false,
  runtimePort: '8080',
  warmPoolSize: '0',
  maxConcurrentSessions: '',
  idleHibernateSeconds: '',
  ttlSeconds: '',
}
describe('agent deployment controls', () => {
  it('leaves previous deployment defaults intact', () => {
    expect(check({})).toEqual({ fields: {}, problems: [] })
    expect(plan(draft).manifest).not.toHaveProperty('guardrails')
  })
  it('preserves explicitly selected review and response controls', () => {
    const controls: Controls = {
      ...initialControls,
      mode: 'ask',
      timeout: '5',
      calls: '20',
      writes: '4',
      repeats: '2',
      pii: 'redact',
      injection: 'block',
      dlp: true,
    }
    const m = plan({ ...draft, controls }).manifest!
    expect(m).toMatchObject({
      egress_mode: 'ask',
      egress_approval_timeout_seconds: 5,
      sequence: { max_tool_calls: 20, max_repeats: 2, max_writes: 4 },
      guardrails: { pii: 'redact', injection: 'block' },
      dlp: true,
    })
    expect(controlSummary(m)).toContain('Request limit 20')
  })
  it('omits unspecified sequence fields', () =>
    expect(check({ writes: '4' }).fields.sequence).toEqual({ max_writes: 4 }))
  it.each([
    { timeout: '4' },
    { timeout: '241' },
    { calls: '4294967296' },
    { calls: '0' },
    { repeats: '1' },
    { writes: '0' },
    { writes: '1.5' },
    { repeats: '1e2' },
  ])('rejects invalid thresholds %j', (change) => {
    expect(plan({ ...draft, controls: { ...initialControls, ...change } }).manifest).toBeNull()
  })
  it('accepts the runtime boundaries', () =>
    expect(check({ timeout: '240', calls: '4294967295', writes: '1', repeats: '2' }).problems).toEqual(
      [],
    ))
  it('normalizes methods and preserves exact path prefixes', () => {
    expect(check({ rules: [rule] }).fields.egress_rules).toEqual([
      { host, methods: ['GET', 'HEAD'], path_prefixes: ['/public/', '/reports/'], max_body_bytes: 500 },
    ])
  })
  it('does not retarget removed hosts', () => {
    const next = plan({
      ...draft,
      egressHosts: ['other.example'],
      controls: { ...initialControls, rules: [rule] },
    })
    expect(next.manifest).toBeNull()
    expect(next.problems[0]).toMatch(/allowlist/)
  })
  it.each([
    { ...emptyRule, host },
    { ...rule, paths: 'missing-slash' },
    { ...rule, methods: 'GET2' },
    { ...rule, bytes: '0' },
    { ...rule, bytes: '9007199254740992' },
  ])('refuses malformed drafts %j', (r) =>
    expect(check({ rules: [r] }).problems.length).toBeGreaterThan(0),
  )
  it('counts matching parent rules only across label boundaries', () => {
    const sub = { ...rule, host: 'api.docs.example' }
    expect(
      coverage(['.Docs.Example.', 'api.docs.example', 'notdocs.example'], [rule, sub]).map(
        (x) => x.matching,
      ),
    ).toEqual([[1], [1, 2], []])
  })
  it('keeps independent alternative rules', () => {
    const second = { ...emptyRule, host, paths: '/export/' }
    const result = check({ rules: [rule, second] })
    expect(result.fields.egress_rules?.[1]).toEqual({ host, path_prefixes: ['/export/'] })
  })
  it.each(['ask', 'sentinel'] as const)('exposes conditional access for %s', (egress_mode) => {
    const r = reachOf({
      name: 'agent',
      version: '1',
      digest_sha256: '',
      created_at: '',
      manifest: { template: 'node', egress_mode },
    })
    expect(r.tier).toBe('scoped')
    expect(reachSummary(r)).toContain('no preapproved hosts')
    expect(reachSummary(r)).toContain('review')
  })
  it('rejects invalid owner metadata', () => {
    expect(plan({ ...draft, compute: { ...defaults, owner: 'x'.repeat(121) } }).manifest).toBeNull()
    expect(plan({ ...draft, compute: { ...defaults, owner: 'team\nother' } }).manifest).toBeNull()
  })
})
