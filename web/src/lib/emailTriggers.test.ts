// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { describe, it, expect } from 'vitest'
import { describeBounds, ingressPath, parseMaxRuns, parseSenders, splitWebhooks, type Webhook } from './emailTriggers'

const base = { agent: 'a', enabled: true, created_at: '', runs: 0 }

describe('email triggers', () => {
  it('shows only email webhooks and counts the rest', () => {
    const list: Webhook[] = [
      { ...base, id: '1', kind: 'email', senders: ['@x.com'] },
      { ...base, id: '2' },
      { ...base, id: '3', kind: '' },
    ]
    const { email, hidden } = splitWebhooks(list)
    expect(email.map((w) => w.id)).toEqual(['1'])
    expect(hidden).toBe(2)
  })

  it('parses addresses and domains, lower-cases and drops repeats', () => {
    expect(parseSenders('Alice@Example.com, @corp.example\nalice@example.com  bob@x.io').senders).toEqual([
      'alice@example.com',
      '@corp.example',
      'bob@x.io',
    ])
  })

  it('requires at least one sender and refuses bad entries', () => {
    expect(parseSenders('').error).toMatch(/at least one/)
    expect(parseSenders(' , ').error).toMatch(/at least one/)
    expect(parseSenders('alice').error).toMatch(/'alice'/)
    expect(parseSenders('@localhost').error).toBeTruthy()
    expect(parseSenders('a@b').error).toBeTruthy()
    expect(parseSenders('a..b@x.com').error).toBeTruthy()
    expect(parseSenders('ok@x.com bad').error).toMatch(/'bad'/)
    expect(parseSenders('*@x.com').error).toBeTruthy()
    expect(parseSenders('@-x.com').error).toBeTruthy()
  })

  it('refuses more than 100 senders', () => {
    const many = Array.from({ length: 101 }, (_, i) => `u${i}@x.com`).join(' ')
    expect(parseSenders(many).error).toMatch(/At most 100/)
  })

  it('checks the optional run cap', () => {
    expect(parseMaxRuns('')).toEqual({})
    expect(parseMaxRuns('25')).toEqual({ value: 25 })
    expect(parseMaxRuns('0').error).toBeTruthy()
    expect(parseMaxRuns('2.5').error).toBeTruthy()
    expect(parseMaxRuns('-1').error).toBeTruthy()
  })

  it('builds the ingress path and describes bounds', () => {
    expect(ingressPath('abc')).toBe('/v1/hooks/abc')
    expect(describeBounds(undefined)).toBe('No limit set')
    expect(describeBounds({ max_runs: 50, max_cost: null })).toBe('50 runs')
  })
})
