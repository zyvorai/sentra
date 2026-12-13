// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { describe, expect, it } from 'vitest'
import { esc, evidenceReportHtml } from './evidenceReport'

const pack = (over: Record<string, unknown> = {}) => ({
  digest: 'abc123',
  signature: 'sig',
  signer: 'pub456',
  bundle: {
    format: 'sentra.evidence/1',
    period: { from: '2026-03-01T00:00:00.000Z', to: '2026-04-01T00:00:00.000Z' },
    generated_at: '2026-04-01T00:00:01.000Z',
    audit_chain: { verified: true, broken_at: null, period_entries: 12, first_seq: 5, last_seq: 16, last_hash: 'h' },
    sessions: { total: 3, by_status: { completed: 2, failed: 1 }, by_agent: { inv: 3 }, brokered_requests: 9 },
    approvals: { total: 1, pending: 0, by_decision: { approved: 1 }, items: [{ kind: 'egress', subject: 'api.example', status: 'approved', created_at: 't1', decided_at: 't2', waited_seconds: 4 }] },
    refusals: { total: 1, listed: 1, by_action: { 'egress.write': 1 }, items: [{ seq: 7, at: 't', action: 'egress.write', subject: 'x' }] },
    emergency_stops: [],
    spend: { calls: 5, failed_calls: 1, prompt_tokens: 100, completion_tokens: 50, unpriced_calls: 5, cost: null, by_model: { m: { calls: 5, cost: 0 } } },
    agents: [{ name: 'inv', version: 'v1', owner: null }],
    masking: 'counts and identifiers only',
    ...over,
  },
})

describe('evidenceReportHtml', () => {
  it('prints the period, the chain check, the digest and says it is not signed', () => {
    const html = evidenceReportHtml(pack())
    expect(html).toContain('2026-03-01T00:00:00.000Z to 2026-04-01T00:00:00.000Z')
    expect(html).toContain('Chain verified')
    expect(html).toContain('abc123')
    expect(html).toContain('pub456')
    expect(html).toMatch(/not signed/)
    expect(html).toContain('No prices are set')
    expect(html).toContain('No emergency stops in this period.')
    expect(html).toContain('nobody named')
  })

  it('shows a broken chain loudly and prices when there are some', () => {
    const html = evidenceReportHtml(pack({ audit_chain: { verified: false, broken_at: 9 }, spend: { calls: 1, cost: 1.5, currency: 'USD' } }))
    expect(html).toMatch(/Chain verified<\/td><td>NO/)
    expect(html).toContain('Cost 1.50 USD')
  })

  it('escapes everything an agent or a person wrote', () => {
    const evil = '<script>alert(1)</script>'
    const html = evidenceReportHtml(pack({
      agents: [{ name: evil, version: '"v"', owner: "o'" }],
      sessions: { total: 1, by_status: { [evil]: 1 }, by_agent: {}, brokered_requests: 0 },
      approvals: { total: 1, pending: 0, by_decision: {}, items: [{ kind: 'k', subject: evil, status: 's', created_at: 't' }] },
    }))
    expect(html).not.toContain('<script>')
    expect(html).toContain('&lt;script&gt;')
    expect(esc(`<a href="x">&'`)).toBe('&lt;a href=&quot;x&quot;&gt;&amp;&#39;')
  })

  it('refuses something that is not a pack and survives missing sections', () => {
    expect(() => evidenceReportHtml({})).toThrow('not an evidence pack')
    expect(() => evidenceReportHtml(null)).toThrow()
    expect(() => evidenceReportHtml({ bundle: { format: 'sentra.evidence/1' } })).not.toThrow()
  })
})
