// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { describe, expect, it } from 'vitest'
import { displayStatus, isPaused } from './runStatus'

describe('displayStatus', () => {
  it('shows a paused running run as waiting', () => {
    expect(displayStatus({ status: 'running', waiting: true })).toBe('waiting')
  })
  it('leaves a working run as running', () => {
    expect(displayStatus({ status: 'running' })).toBe('running')
    expect(displayStatus({ status: 'running', waiting: false })).toBe('running')
  })
  it('never calls a run that is not running waiting', () => {
    for (const status of ['completed', 'failed', 'cancelled', 'expired', 'hibernated'])
      expect(displayStatus({ status, waiting: true })).toBe(status)
  })
})

describe('isPaused', () => {
  it('is true only for a running run that is waiting', () => {
    expect(isPaused({ status: 'running', waiting: true })).toBe(true)
    expect(isPaused({ status: 'running' })).toBe(false)
    expect(isPaused({ status: 'completed', waiting: true })).toBe(false)
  })
})
