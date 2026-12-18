// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { describe, expect, it } from 'vitest'
import type { AgentRecord, RunReport, SessionView } from '../api/agents'
import { cases, compareTrials, deploymentStats, humanReview, prepareTrial, trialInput, trialRuns } from './arenaTrials'

const trial = cases[0]
const nonce = 'b'.repeat(32)
const agent = (name: string) => ({ name, version: 'a'.repeat(12), digest_sha256: 'a'.repeat(64) }) as AgentRecord
function run(id: string, extra: Partial<SessionView> = {}) {
  return { id, agent: 'responder', agent_version: 'aaa', status: 'completed', start_mode: 'cold',
    input: trialInput(trial), request_id: 'lab:' + nonce + ':0', created_at: '2026-05-01', ...extra } as SessionView
}
function check(check: string, result: 'passed' | 'failed' = 'passed', source = 'host') {
  return { source, check, result }
}
function report(id: string, ...checked: RunReport['checked']) {
  return { session_id: id, agent: 'responder', status: 'completed', checked, generated_at: '2026-05-01',
    did: [], rollback: [], remaining: [], not_checked: [] } satisfies RunReport
}

describe('Arena trials', () => {
  it('uses identical cold inputs for distinct agents and keeps review criteria out of requests', () => {
    expect(new Set(cases.map(t => t.id)).size).toBe(cases.length)
    for (const t of cases) {
      const [a, b] = prepareTrial(t, [agent('one'), agent('two')], nonce)
      expect(a.request.input).toEqual(b.request.input)
      expect(a.request.input).not.toHaveProperty('rubric')
      expect(a.request.start_policy).toBe('cold-only')
      expect(a.request.request_id).not.toBe(b.request.request_id)
      expect(a.expected_digest_sha256).toBe('a'.repeat(64))
    }
    for (const names of [[], ['a', 'a'], ['a', 'b', 'c', 'd']]) {
      expect(() => prepareTrial(trial, names.map(agent), nonce)).toThrow()
    }
  })
  it('requires exact input and independent cold runs, tolerating reordered JSON fields', () => {
    const input = trialInput(trial)
    const valid = run('yes', { input: Object.fromEntries(Object.entries(input).reverse()) })
    const others: Partial<SessionView>[] = [
      { input: { ...input, facts: [...input.facts].reverse() } }, { input: { ...input, secret: true } },
      { input: null }, { input: trialInput(cases[1]) }, { start_mode: 'warm' }, { rerun_of: 'old' },
      { parent_session_id: 'other' }, { request_id: 'lab:other:0' },
    ]
    expect(trialRuns([valid, ...others.map(row => run('no', row))], trial)).toEqual([valid])
  })
  it('keeps versions separate and distinguishes missing timing from zero', () => {
    const stats = deploymentStats([run('a', { startup_ms: 0 }), run('b', { startup_ms: 9, status: 'failed' }),
      run('c', { status: 'running', startup_ms: null }), run('d', { agent_version: 'bbb' })])
    expect(stats[0]).toMatchObject({ median: 4.5, samples: 2, completed: 1, terminal: 2, active: 1 })
    expect(stats[1].median).toBeNull()
  })
  it('diffs by source and label and omits raw evidence from the summary', () => {
    const diff = compareTrials(trial, run('a'), run('b'),
      report('a', check('secret'), check('retry', 'failed'), check('moved')),
      report('b', check('moved', 'passed', 'changed'), check('retry'), check('secret', 'failed')))
    expect(diff.summary).toMatchObject({ regressed: 1, recovered: 1, added: 1, removed: 1, coverage: 'Checks changed' })
    expect(JSON.stringify(diff.summary)).not.toMatch(/secret|objective|facts/)
    expect(compareTrials(trial, run('a'), run('b'), report('a'), report('b')).summary.coverage).toBe('No checks')
  })
  it('refuses mismatched reports, duplicate checks, self-comparison and active runs', () => {
    const diff = (other: SessionView, r: RunReport) => compareTrials(trial, run('a'), other, report('a'), r)
    expect(() => diff(run('b'), report('a'))).toThrow()
    expect(() => diff(run('a'), report('a'))).toThrow()
    expect(() => diff(run('b'), report('b', check('x'), check('x')))).toThrow()
    expect(() => diff(run('b', { status: 'running' }), report('b'))).toThrow()
  })
  it('requires explicit review of every criterion', () => {
    expect(humanReview(trial, ['met'])).toMatchObject({ outcome: 'Incomplete', pending: 2 })
    expect(humanReview(trial, ['met', 'met', 'missed']).outcome).toBe('Needs revision')
    expect(humanReview(trial, ['met', 'met', 'met']).outcome).toBe('Meets rubric')
  })
})
