// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { it, expect } from 'vitest'
import type { TriggerItem } from '../api/agents'
import { defaults, planFolder, matchesPlan, simulate, type Catalog, type Draft } from './folderPlanner'
import { unifyTriggers } from './triggers'
const now = Date.UTC(2026, 0, 5, 8, 59)
const demo = { id: 'pdf', title: 'PDF', description: 'Read a PDF', accepts: ['pdf'], max_bytes: 100 }
const catalog: Catalog = { demos: [demo], items: [], watch_root_configured: true }
const watch: TriggerItem = {
  id: '1',
  use_case: 'pdf',
  kind: 'folder',
  dir: 'inbox',
  enabled: true,
  runs: 0,
  interval_seconds: 30,
}
const plan = (fields: Partial<Draft> = {}, data = catalog) =>
  planFolder({ ...defaults, useCase: 'pdf', dir: 'inbox', ...fields }, data, now)
const file = (name: string, size = 1, age = 2000) => ({ name, size, lastModified: now - age })
it('sends just the interval fields and previews subsequent scans', () => {
  const p = plan()
  expect(p.body).toEqual({ use_case: 'pdf', kind: 'folder', dir: 'inbox', interval_seconds: 30 })
  expect(p.next[0]).toBe(now + 30000)
  expect(p.next).toHaveLength(5)
  expect(matchesPlan(watch, p)).toBe(true)
  expect(matchesPlan({ ...watch, cron: '* * * * *' }, p)).toBe(false)
})
it('switches to normalized UTC cron and ignores an unused interval', () => {
  const p = plan({ mode: 'cron', cron: '  0  9 * * 1-5 ', interval: 'bad' })
  expect(p.body).toEqual({ use_case: 'pdf', kind: 'folder', dir: 'inbox', cron: '0 9 * * 1-5' })
  expect(p.next[0]).toBe(now + 60000)
  expect(matchesPlan({ ...watch, cron: '0 9 * * 1-5', interval_seconds: null }, p)).toBe(true)
  expect(() => plan({ mode: 'cron', cron: '1 1 31 2 *' })).toThrow()
})
it('enforces runtime directory and interval limits', () => {
  for (const dir of ['', 'a/b', '..', '.hidden', 'a b', 'x'.repeat(65), 'ü'])
    expect(() => plan({ dir })).toThrow()
  for (const interval of ['0', '4', '5.1', '5e1', '86401', ''])
    expect(() => plan({ interval })).toThrow()
  for (const interval of ['5', '86400'])
    expect(plan({ interval, dir: 'A_1-.' + 'x'.repeat(59) }).body).toMatchObject({
      interval_seconds: Number(interval),
    })
})
it('requires a configured root and file support', () => {
  expect(() => plan({}, { ...catalog, watch_root_configured: false })).toThrow(/disabled/)
  expect(() => plan({}, { ...catalog, demos: [{ ...demo, accepts: [] }] })).toThrow()
  expect(() => plan({ useCase: 'removed' })).toThrow()
})
it('distinguishes active duplicates, shared directories and inactive watches', () => {
  const shared = plan(
    {},
    {
      ...catalog,
      items: [
        { ...watch, use_case: 'csv' },
        { ...watch, enabled: false },
        { ...watch, kind: 'webhook' },
      ],
    },
  )
  expect(shared.shared).toHaveLength(1)
  expect(shared.duplicate).toBe(false)
  expect(plan({}, { ...catalog, items: [watch] }).duplicate).toBe(true)
})
it('invalidates a review when the use case or folder configuration changes, ignoring routine counters', () => {
  const withWatch = (item: TriggerItem) => plan({}, { ...catalog, items: [item] }).fingerprint
  expect(withWatch(watch)).toBe(withWatch({ ...watch, runs: 99 }))
  expect(withWatch(watch)).not.toBe(withWatch({ ...watch, interval_seconds: 15 }))
  expect(plan().fingerprint).not.toBe(
    plan({}, { ...catalog, demos: [{ ...demo, max_bytes: 10 }] }).fingerprint,
  )
})
it('accounts for empty and oversized files in sorted five-slot batches', () => {
  const files = [
    file('f.pdf'),
    file('a.pdf', 0),
    file('e.PDF', 100),
    file('c.pdf'),
    file('b.pdf', 101),
    file('d.pdf'),
  ]
  const result = simulate(files, demo, now)
  expect(result).toMatchObject({ eligible: 4, skipped: 2, ignored: 0, scans: 2 })
  expect(result.rows[5]).toMatchObject({ name: 'f.pdf', scan: 2 })
  expect(result.rows[0].reason).toBe('Empty file')
  expect(result.rows[1].reason).toBe('Over size limit')
})
it('consumes no slots for hidden, unsupported, duplicate or unsettled samples', () => {
  const r = simulate(
    [file('.x.pdf'), file('bad.txt'), file('young.pdf', 1, 1000), file('ok.PDF'), file('ok.PDF')],
    demo,
    now,
  )
  expect(r).toMatchObject({ ignored: 4, scans: 1, eligible: 1 })
  expect(r.rows.filter((row) => row.scan !== null)).toHaveLength(1)
})
it('orders Unicode by UTF-8 bytes and bounds local samples', () => {
  expect(
    simulate([file('😀.pdf'), file('\ue000.pdf'), file('Z.pdf')], demo, now).rows.map((r) => r.name),
  ).toEqual(['Z.pdf', '\ue000.pdf', '😀.pdf'])
  expect(() =>
    simulate(
      Array.from({ length: 201 }, () => file('f.pdf')),
      demo,
      now,
    ),
  ).toThrow()
})
it('displays cron and next scan only for folder triggers', () => {
  const next_scan_at = new Date(now).toISOString()
  const trigger = { ...watch, interval_seconds: null, cron: '0 9 * * *', next_scan_at }
  const rows = unifyTriggers([], [trigger, { ...trigger, id: '2', kind: 'webhook' }])
  expect(rows.find((r) => r.kind === 'folder')).toMatchObject({
    nextRunAt: next_scan_at,
    when: 'New files in inbox, checked using 0 9 * * * UTC',
  })
  expect(rows.find((r) => r.kind === 'webhook')).toMatchObject({ nextRunAt: null, when: 'When called' })
})
