// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { describe, expect, it } from 'vitest'
import type { CanaryView } from '../api/agentGateway'
import { abortRuleText, abortedNotice, describeStats, downPercent } from './canary'

const view = (over: Partial<CanaryView> = {}): CanaryView => ({
  agent: 'bot',
  version: 'abcdef0123456789',
  percent: 10,
  state: 'active',
  started_at: '2026-12-18T00:00:00Z',
  eval_gate_skipped: false,
  live_version: 'live',
  canary: { runs: 0, failed: 0, rated: 0, down: 0 },
  live: { runs: 0, failed: 0, rated: 0, down: 0 },
  abort_rule: { failed_runs: 3, min_rated_runs: 10, thumbs_down_gap_points: 20 },
  ...over,
})

describe('canary text', () => {
  it('works out the thumbs-down share, and says so when nothing is rated', () => {
    expect(downPercent({ runs: 3, failed: 0, rated: 0, down: 0 })).toBeNull()
    expect(downPercent({ runs: 9, failed: 0, rated: 8, down: 2 })).toBe(25)
  })

  it('describes one side of the comparison', () => {
    expect(describeStats({ runs: 12, failed: 1, rated: 4, down: 1 })).toBe('12 runs, 1 failed, 25% thumbs-down of 4 rated')
    expect(describeStats({ runs: 1, failed: 0, rated: 0, down: 0 })).toBe('1 run, 0 failed, none rated yet')
  })

  it('states the stop rule with the numbers the runtime sent', () => {
    expect(abortRuleText(view())).toBe(
      "It stops by itself if 3 of its runs fail, or if its thumbs-down rate is 20 points above the live version's over at least 10 rated runs.",
    )
  })

  it('shows a notice only for a canary that was stopped by the rule', () => {
    expect(abortedNotice(null)).toBeNull()
    expect(abortedNotice(view())).toBeNull()
    expect(abortedNotice(view({ state: 'promoted' }))).toBeNull()
    expect(abortedNotice(view({ state: 'aborted', reason: '3 of its runs failed' }))).toBe(
      'The last canary of abcdef01 was stopped: 3 of its runs failed. The live version serves every new session.',
    )
  })
})
