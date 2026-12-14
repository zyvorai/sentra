// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { expect, it } from 'vitest'
import { activation, catalog, health, limits, plan, senderConfig, validHook } from './webhookSetup'
const id = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
const demo = { id: 'pdf', title: 'Read', description: 'Extract', max_bytes: 100, accepts: ['pdf'] }
const row = {
  id,
  kind: 'webhook' as const,
  use_case: 'pdf',
  hook: '/v1/triggers/' + id + '/hook',
  enabled: true,
  runs: 0,
  secret: 'ac'.repeat(32),
}
const review = plan(catalog([demo], []), 'pdf')!

it('sends only the selected use case and webhook kind', () => {
  expect(review.body).toEqual({ kind: 'webhook', use_case: 'pdf' })
  expect(plan(catalog([demo], []), 'missing')).toBeNull()
  expect(plan(catalog([{ ...demo, accepts: [] }], []), 'pdf')).toBeNull()
})
it('excludes payloads, secrets and server error text from inventory and downloads', () => {
  const source = { ...row, last_error: 'private-server-error' }
  const data = catalog([demo], [source, { ...row, kind: 'folder' }])
  expect(data.hooks).toHaveLength(1)
  expect(health(data.hooks[0], demo)).toBe('Last run failed')
  for (const item of [data, senderConfig(source, demo), activation(row, review).hook]) {
    expect(JSON.stringify(item)).not.toContain(row.secret)
    expect(JSON.stringify(item)).not.toContain('private-server-error')
  }
})
it('requires the exact runtime trigger path for downloads', () => {
  for (const hook of [
    'https://example.org' + row.hook,
    row.hook + '?token=secret',
    '/v1/triggers/other/hook',
    null,
  ]) {
    expect(validHook({ ...row, hook })).toBe(false)
    expect(() => senderConfig({ ...row, hook }, demo)).toThrow()
  }
  expect(() => senderConfig({ ...row, enabled: false }, demo)).toThrow()
  expect(() => senderConfig(row, { ...demo, id: 'other' })).toThrow()
})
it('keeps the transport limit even for larger use cases', () => {
  expect(limits({ ...demo, max_bytes: 128 * 1024 * 1024 })).toBe(64 * 1024 * 1024)
  expect(senderConfig(row, demo)).toEqual({
    format: 'sentra-webhook/1',
    hook: row.hook,
    max_bytes: 100,
    accepts: ['pdf'],
  })
})
it('rejects missing credentials, mismatched records and existing IDs', () => {
  for (const fields of [
    { secret: undefined },
    { secret: 'bad' },
    { use_case: 'other' },
    { enabled: false },
  ]) {
    expect(() => activation({ ...row, ...fields }, review)).toThrow()
  }
  const existing = plan(catalog([demo], [row]), 'pdf')!
  expect(() => activation(row, existing)).toThrow()
  expect(activation(row, review).secret).toBe(row.secret)
})
it('rechecks active endpoints and extraction settings while ignoring counters', () => {
  const original = plan(catalog([demo], [row]), 'pdf')!
  expect(original.fingerprint).not.toBe(review.fingerprint)
  expect(plan(catalog([demo], [{ ...row, runs: 7 }]), 'pdf')?.fingerprint).toBe(original.fingerprint)
  expect(plan(catalog([{ ...demo, max_bytes: 101 }], [row]), 'pdf')?.fingerprint).not.toBe(
    original.fingerprint,
  )
})
it('separates missing use cases and inactive hooks from execution results', () => {
  expect(health(row)).toBe('Use case missing')
  expect(health({ ...row, enabled: false }, demo)).toBe('Disabled')
  expect(health(row, demo)).toBe('No successful runs')
  expect(health({ ...row, runs: 5 }, demo)).toBe('Last run succeeded')
})
