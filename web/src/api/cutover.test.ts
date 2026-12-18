// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { expect, it, vi } from 'vitest'
import { apiGet } from './client'
import { readEvidence } from './cutover'

vi.mock('./client', () => ({ apiGet: vi.fn(), apiPost: vi.fn() }))

it('uses four distinct reads and retains partial evidence when the runtime is offline', async () => {
  const get = vi.mocked(apiGet)
  get.mockResolvedValueOnce({ checks: [{ name: 'rsync', status: 'ok' }] })
    .mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ items: [{ name: 'a', state: 'running' }] })
  const result = await readEvidence()
  expect(get.mock.calls.map(([url]) => url)).toEqual(['/api/migrations/readiness',
    '/api/migrations', '/api/runtime/capabilities', '/api/vms'])
  expect(result.inventory?.[0].name).toBe('a')
  expect(result.capabilities).toBeUndefined()
  expect(result.checks).toHaveLength(1)
  expect(result.migrations).toEqual([])
})

it('rejects malformed activity and capability responses', async () => {
  vi.mocked(apiGet).mockResolvedValueOnce({ checks: [null] }).mockResolvedValueOnce([{}])
    .mockResolvedValueOnce({ migration: [{ backend: 'test', transports: [null] }] })
    .mockRejectedValueOnce(new Error('no inventory'))
  expect(await readEvidence()).toMatchObject({
    inventory: undefined, checks: undefined, migrations: undefined, capabilities: [],
  })
})
