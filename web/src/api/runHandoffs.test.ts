// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { beforeEach, expect, it, vi } from 'vitest'
import { getSession, getSessionReport, type AgentRecord, type SessionView } from './agents'
import { admit } from './operationsLab'
import { confirmHandoff, reviewHandoff } from './runHandoffs'

vi.mock('./agents', () => ({ getSession: vi.fn(), getSessionReport: vi.fn() }))
vi.mock('./operationsLab', () => ({ admit: vi.fn() }))

const source = { id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', agent: 'one',
  agent_version: 'old', status: 'failed', input: 'private' } as SessionView
const target = { name: 'two', version: 'b'.repeat(12), digest_sha256: 'b'.repeat(64) } as AgentRecord

beforeEach(() => vi.resetAllMocks())

it('previews without reads or writes and retries with the same reviewed ticket', async () => {
  const review = await reviewHandoff(source, target, 'recovery', 'brief', false)
  expect(getSessionReport).not.toHaveBeenCalled()
  expect(getSession).not.toHaveBeenCalled()
  expect(admit).not.toHaveBeenCalled()
  expect(JSON.stringify(review)).not.toContain('private')
  vi.mocked(getSession).mockResolvedValue(source)
  vi.mocked(admit).mockResolvedValueOnce({ ticket: review.ticket, error: 'Unconfirmed' })
    .mockResolvedValueOnce({ ticket: review.ticket, run: { ...source, agent: 'two' } })
  expect((await confirmHandoff(review)).error).toBe('Unconfirmed')
  expect((await confirmHandoff(review)).run?.agent).toBe('two')
  expect(getSession).toHaveBeenCalledTimes(2)
  expect(vi.mocked(admit).mock.calls.map(([ticket]) => ticket)).toEqual([review.ticket, review.ticket])
})

it('never starts a run after loss of source access or a changed status', async () => {
  const review = await reviewHandoff(source, target, 'review', 'brief', false)
  vi.mocked(getSession).mockRejectedValueOnce(new Error('forbidden')).mockResolvedValueOnce({ ...source, status: 'completed' })
  await expect(confirmHandoff(review)).rejects.toThrow()
  await expect(confirmHandoff(review)).rejects.toThrow()
  expect(admit).not.toHaveBeenCalled()
})

it('does not silently omit requested evidence after a failed read', async () => {
  vi.mocked(getSessionReport).mockRejectedValueOnce(new Error('unavailable'))
  await expect(reviewHandoff(source, target, 'review', 'brief', true)).rejects.toThrow()
  expect(admit).not.toHaveBeenCalled()
})
