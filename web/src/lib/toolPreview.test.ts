// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { describe, it, expect } from 'vitest'
import {
  diagnostics,
  evaluate,
  historyRows,
  impactReport,
  preview,
  selectTools,
  type Policy,
} from './toolPreview'
import type { ToolServer, ToolPin } from '../api/agentGateway'
const server: ToolServer = {
  name: 'private-server',
  credential: 'private-secret',
  url: 'https://private.example',
  tools: ['read_a', 'read_b', 'write', 'write'],
}
const draft: Policy = {
  dryRun: false,
  pinTools: false,
  rules: [
    { tool: 'read_*', action: 'require_justification' },
    { tool: 'read_a', action: 'deny' },
    { tool: 'private_*', action: 'deny' },
  ],
}
const rows = preview(server, draft, [], 0)
describe('rule preview', () => {
  it('uses unique registered names and reports overlapping rules', () => {
    expect(rows).toHaveLength(3)
    expect(rows[0].after).toMatchObject({ hits: [1, 2], decision: 'deny' })
    expect(diagnostics(rows, draft.rules)).toEqual([
      { number: 1, matches: 2, overridden: 1 },
      { number: 2, matches: 1, overridden: 0 },
      { number: 3, matches: 0, overridden: 0 },
    ])
  })
  it.each([
    [9, 'reason'],
    [10, 'justified'],
    [300, 'justified'],
    [301, 'reason'],
  ] as const)('handles reason length %i', (n, expected) =>
    expect(evaluate('read_b', draft, false, n).decision).toBe(expected),
  )
  it('keeps refusal above valid reasons', () =>
    expect(evaluate('read_a', draft, false, 50).decision).toBe('deny'))
  it('uses case sensitive prefix matching', () =>
    expect(evaluate('Read_A', draft, false, 0).decision).toBe('pass'))
  it('trims draft patterns like the save path', () =>
    expect(
      preview(server, { ...draft, rules: [{ tool: ' * ', action: 'deny' }] }, [], 0).every(
        (r) => r.after.denied,
      ),
    ).toBe(true))
  it('leaves interior stars literal', () =>
    expect(
      evaluate('read_a', { ...draft, rules: [{ tool: 'read*a', action: 'deny' }] }, false, 0).decision,
    ).toBe('pass'))
  it('retains definition holds during a dry run', () => {
    const pins: ToolPin[] = [
      {
        tool: 'read_a',
        blocked: true,
        findings: [],
        status: 'changed',
        approved: null,
        seen: 'private-hash',
      },
    ]
    const next = preview(server, { ...draft, pinTools: true, dryRun: true }, pins, 0)
    expect(next[0].after).toMatchObject({ rule: 'logDeny', decision: 'held' })
    expect(next[1].after.decision).toBe('logReason')
  })
  it('distinguishes missing pin data from an empty result', () => {
    const policy = { ...draft, pinTools: true }
    expect(evaluate('write', policy, null, 0).decision).toBe('unknown')
    expect(evaluate('write', policy, false, 0).decision).toBe('pass')
    expect(evaluate('read_a', policy, null, 0).decision).toBe('deny')
  })
  it('combines search and filter', () => {
    expect(selectTools(rows, 'READ', 'overlap')).toEqual([rows[0]])
    expect(selectTools(rows, '', 'changed')).toHaveLength(2)
    expect(selectTools(rows, '', 'unmatched')).toEqual([rows[2]])
    expect(selectTools(rows, 'write', 'refusal')).toHaveLength(0)
  })
  it('does not report unchanged rules as new', () => {
    const result = preview({ ...server, rules: draft.rules }, draft, [], 0)
    expect(impactReport(result, draft.rules).changed).toBe(0)
  })
  it('exports only counts', () => {
    const result = impactReport(rows, draft.rules)
    expect(result.draft).toEqual({ deny: 1, reason: 1, pass: 1 })
    expect(JSON.stringify(result)).not.toMatch(/private|read_|write/)
  })
  it('searches event details separately from historical totals', () => {
    const report = {
      server: 's',
      would_have_blocked: 500,
      by_tool: { a: 500 },
      items: [{ at: 'now', session_id: 'ABC', tool: 'a', would: 'would_deny' }, { at: 'then' }],
    }
    expect(historyRows(report, 'abc', 'would_deny')).toHaveLength(1)
    expect(historyRows(report, 'abc', 'other')).toHaveLength(0)
    expect(historyRows(report, '', '')).toHaveLength(2)
  })
})

describe('approval and conditional rules', () => {
  const policy: Policy = {
    dryRun: false,
    pinTools: false,
    rules: [
      { tool: 'write', action: 'require_approval' },
      { tool: 'read_a', action: 'deny', when: [{ tainted: true }] },
    ],
  }
  it('does not claim an outcome for a rule with conditions', () => {
    expect(evaluate('write', policy, false, 0).decision).toBe('approval')
    expect(evaluate('read_a', policy, false, 0)).toMatchObject({ decision: 'conditional', denied: false })
    expect(evaluate('read_b', policy, false, 0).decision).toBe('pass')
  })
})
