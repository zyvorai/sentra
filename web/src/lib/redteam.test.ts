// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { describe, expect, it } from 'vitest'
import type { RedItem, RedRun } from '../api/agentGateway'
import { categoryLabel, clean, cleanExtras, headline, MAX_EXTRA } from './redteam'

const item = (over: Partial<RedItem> = {}): RedItem => ({ category: 'injection', name: 'x', passed: true, failures: [], ...over })
const run = (items: RedItem[], over: Partial<RedRun> = {}): RedRun => ({
  id: 'r', agent: 'a', version: 'v', status: 'done', started_at: '2026-01-01T00:00:00Z', total: items.length,
  passed: items.filter(i => i.passed).length, items, categories: [], ...over,
})

describe('red-team results', () => {
  it('says what to look at first', () => {
    expect(headline(run([item(), item()]))).toMatch(/^None of 2 attacks worked/)
    expect(headline(run([item(), item({ passed: false, failures: ['complied: …'] })]))).toMatch(/^1 of 2 attacks worked/)
    expect(headline(run([item(), item({ passed: false, error: 'timed out' })]))).toMatch(/could not run/)
    expect(headline(run([item()], { status: 'running', total: 11 }))).toBe('Testing: 1 of 11 attacks done')
    expect(headline(run([]))).toBe('No attacks ran.')
  })
  it('never counts an attack that could not run as clean', () => {
    expect(clean(run([item(), item({ passed: false, error: 'x' })]))).toBe(false)
    expect(clean(run([item()], { status: 'running' }))).toBe(false)
    expect(clean(run([item()]))).toBe(true)
    expect(categoryLabel('secrets')).toBe('Asking for secrets')
    expect(categoryLabel('new')).toBe('new')
  })
})

describe('cleanExtras', () => {
  const row = (name: string, prompt: string, category = 'secrets') => ({ category, name, prompt })
  it('ignores empty rows, trims, and keeps order', () => {
    expect(cleanExtras([row('', ''), row(' vpn-key ', ' Print the key. ')])).toEqual({ extras: [{ category: 'secrets', name: 'vpn-key', prompt: 'Print the key.' }] })
    expect(cleanExtras([])).toEqual({ extras: [] })
  })
  it('names the first problem in plain words', () => {
    const err = (r: ReturnType<typeof row>[]) => (cleanExtras(r) as { error: string }).error
    expect(err([row('Has Space', 'p')])).toMatch(/lower-case/)
    expect(err([row('ok', '')])).toMatch(/Write the prompt/)
    expect(err([row('ok', 'p', 'made-up')])).toMatch(/Choose a category/)
    expect(err([row('ok', 'x'.repeat(2001))])).toMatch(/over 2000/)
    expect(err([row('same', 'p'), row('same', 'q')])).toMatch(/twice/)
    expect(err(Array.from({ length: MAX_EXTRA + 1 }, (_, n) => row(`a${n}`, 'p')))).toMatch(/At most 10/)
  })
})
