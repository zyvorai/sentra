// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { describe, expect, it } from 'vitest'
import { evalTrend } from './evalTrends'
import type { EvalRun, EvalSet } from '../api/agentGateway'

const set: EvalSet = { id: 's', name: 'golden', agent: 'bot', cases: [], created_at: '', revision: 2 }
const run = (over: Partial<EvalRun> = {}): EvalRun => ({
  id: 'r', eval_id: 's', agent: 'bot', agent_version: 'v1', status: 'done', started_at: '2026-01-01T00:00:00Z', total: 1,
  revision: 2, results: [{ name: 'a', passed: true, cost: 0.02, checks: [] }], ...over,
})

describe('evalTrend', () => {
  it('takes the latest complete run of the current cases per version, oldest version first', () => {
    const rows = evalTrend(set, [
      run({ agent_version: 'v2', started_at: '2026-01-03T00:00:00Z', results: [{ name: 'a', passed: false, cost: 0, checks: [] }] }),
      run(),
      run({ agent_version: 'v0', revision: 1 }),
      run({ agent_version: 'v3', results: [{ name: 'a', passed: false, cost: 0, checks: [], error: 'timeout' }] }),
      run({ agent_version: 'v4', status: 'running' }),
    ])
    expect(rows).toEqual([
      { agentVersion: 'v1', runs: 1, passRate: 1, costPerCase: 0.02, costPerPass: 0.02 },
      { agentVersion: 'v2', runs: 1, passRate: 0, costPerCase: null, costPerPass: null },
    ])
  })
  it('spreads the cost of the whole run over the cases that passed', () => {
    const [row] = evalTrend(set, [run({ total: 2, results: [{ name: 'a', passed: true, cost: 0.02, checks: [] }, { name: 'b', passed: false, cost: 0.04, checks: [] }] })])
    expect(row.costPerPass).toBeCloseTo(0.06)
  })
})
