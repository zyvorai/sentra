// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { expect, it } from 'vitest'
import { boundsFor, collisions, defaults, forecast, plan } from './schedulePlan'

const now = Date.parse('2026-12-13T00:00:30Z')
const iso = (cron: string) => forecast(cron, now).next.map(n => new Date(n).toISOString())

it('starts at the next minute and counts a rolling week', () => {
  const all = forecast('* * * * *', now)
  expect(all.week).toBe(10080)
  expect(all.next[0]).toBe(now + 30000)
  expect(all.next).toHaveLength(5)
  expect(forecast('0 9 * * 1-5', now).week).toBe(5)
})

it('sorts and deduplicates lists and steps', () => {
  expect(iso('45,0-45/15 * * * *')).toEqual(iso('*/15 * * * *'))
  expect(forecast('5/10 * * * *', now).week).toBe(168)
})

it('uses both calendar constraints and Sunday aliases', () => {
  expect(iso('0 1 * * 7')).toEqual(iso('0 1 * * 0'))
  expect(iso('0 1 13 * 0')[0]).toBe('2026-12-13T01:00:00.000Z')
  expect(iso('0 1 13 * 0')[1]).toBe('2027-06-13T01:00:00.000Z')
})

it('handles leap days and impossible dates', () => {
  expect(forecast('0 0 29 2 *', Date.UTC(2028,0,1)).next).toEqual([Date.UTC(2028,1,29)])
  expect(() => forecast('0 0 31 4 *', now)).toThrow(/366/)
})

it('rejects malformed expressions and oversized fields', () => {
  for (const cron of ['* *', '60 * * * *', '0-2/0 * * * *', '4-1 * * * *', '* * * * 8',
    '0,,2 * * * *', '* * * * mon', '*/2/3 * * * *', '0'.repeat(65) + ' * * * *']) {
    expect(() => forecast(cron, now)).toThrow()
  }
})

it('sends only configured limits', () => {
  expect(boundsFor(defaults)).toEqual({ max_runs: 10 })
  expect(boundsFor({ max_runs: '', max_cost: '.5', max_duration_secs: '120', max_no_progress: '3' }))
    .toEqual({ max_cost: .5, max_duration_secs: 120, max_no_progress: 3 })
})

it('rejects missing, fractional count and overflowing limits', () => {
  for (const max_runs of ['', '-1', '0', '1.1', '4294967296', '1e3']) {
    expect(() => boundsFor({ ...defaults, max_runs })).toThrow()
  }
})

it('checks lifetime and input before activation', () => {
  const test = (input: string, lifetime = '') => plan('* * * * *', { ...defaults, max_duration_secs: lifetime }, input, now)
  expect(test('{}', '30').error).toMatch(/Lifetime/)
  expect(test('{').error).toBeTruthy()
  expect(test('1e500').error).toBeTruthy()
  expect(test('false').input).toBe(false)
  expect(test('{"x":1}', '31').input).toEqual({ x: 1 })
})

it('reports only enabled same-agent next starts', () => {
  const s = { id: 's', agent: 'agent', cron: '* * * * *', next_run_at: new Date(now).toISOString() }
  expect(collisions('agent', [now], [s, { ...s, enabled: false }, { ...s, agent: 'other' },
    { ...s, next_run_at: undefined }])).toEqual([s])
})
