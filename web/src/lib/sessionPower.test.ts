// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { expect, it, vi } from 'vitest'
import type { SessionView } from '../api/agents'
import { blocked, candidates, execute, project, review, type Result } from './sessionPower'

function session(id: string, overrides: Partial<SessionView> = {}): SessionView {
  return {
    id,
    agent: 'desk',
    agent_version: '1',
    sandbox_id: 'vm-' + id,
    status: 'running',
    user_id: 'owner',
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    last_event_seq: 8,
    sandbox_released: false,
    expires_at: null,
    input: 'private-input',
    error: 'private-error',
    ...overrides,
  }
}
const rows = candidates([session('a'), session('b')])
const read = async (id: string) => session(id)
const signal = () => new AbortController().signal
it('excludes terminal sessions and drops payload fields', () => {
  const items = candidates([
    session('a'),
    session('b', { status: 'completed' }),
    session('c', { status: 'hibernating' }),
  ])
  expect(items.map((r) => r.id)).toEqual(['a', 'c'])
  expect(JSON.stringify(items)).not.toContain('private')
  expect(() => candidates([session('a'), session('a')])).toThrow()
})
it('requires the correct source state for both actions', () => {
  const asleep = project(session('a', { status: 'hibernated' }))
  expect(blocked(asleep, 'resume', 0)).toBe('')
  expect(blocked(asleep, 'hibernate', 0)).toBeTruthy()
  expect(blocked(rows[0], 'resume', 0)).toBeTruthy()
  expect(blocked(rows[0], 'hibernate', 0)).toBe('')
})
it('excludes released, incomplete and expired sessions including the deadline instant', () => {
  for (const fields of [
    { sandbox_released: true },
    { sandbox_released: undefined },
    { expires_at: 'broken' },
    { expires_at: new Date(0).toISOString() },
    { sandbox_id: '' },
    { updated_at: '' },
    { last_event_seq: -1 },
  ]) {
    expect(blocked(project(session('a', fields)), 'hibernate', 0)).toBeTruthy()
  }
})
it('rejects empty, oversized or duplicate selections before any requests', async () => {
  const get = vi.fn(read)
  for (const items of [
    [],
    [rows[0], rows[0]],
    Array.from({ length: 11 }, (_, i) => project(session(String(i)))),
  ]) {
    await expect(review(items, 'hibernate', get, signal())).rejects.toThrow()
  }
  expect(get).not.toHaveBeenCalled()
})
it('checks identity, eligibility and freshness without mutating the reviewed record', async () => {
  for (const fields of [
    { id: 'z' },
    { agent: 'other' },
    { agent_version: '2' },
    { user_id: 'other' },
    { sandbox_id: 'other' },
    { last_event_seq: 9 },
    { updated_at: '2026-01-02T00:00:00Z' },
    { expires_at: '2099-01-01T00:00:00Z' },
    { status: 'failed' },
  ]) {
    const [r] = await review([rows[0]], 'hibernate', async (id) => session(id, fields), signal())
    expect(r.state).toBe('skipped')
  }
  expect((await review(rows, 'hibernate', read, signal())).map((r) => r.state)).toEqual([
    'ready',
    'ready',
  ])
})
it('skips a new event after review and proceeds to the next verified session', async () => {
  const log: string[] = []
  const results: Result[] = []
  await execute(
    rows,
    'hibernate',
    async (id) => {
      log.push('read ' + id)
      return session(id, { last_event_seq: id === 'a' ? 9 : 8 })
    },
    async (id, action) => {
      log.push(action + ' ' + id)
      return session(id, { status: 'hibernated' })
    },
    signal(),
    (r) => results.push(r),
  )
  expect(log).toEqual(['read a', 'read b', 'hibernate b'])
  expect(results.map((r) => r.state)).toEqual(['skipped', 'confirmed'])
})
it('does not issue a write if a verification read fails', async () => {
  const write = vi.fn()
  await execute(
    rows,
    'hibernate',
    async () => {
      throw new Error('missing')
    },
    write,
    signal(),
    (r) => expect(r.state).toBe('skipped'),
  )
  expect(write).not.toHaveBeenCalled()
})
it('never replays uncertain writes or attempts remaining actions', async () => {
  for (const reply of [
    null,
    session('a'),
    session('other', { status: 'hibernated' }),
    new Error('timeout'),
  ]) {
    const states: string[] = []
    const write = vi.fn(async () => {
      if (reply instanceof Error) throw reply
      return reply
    })
    await execute(rows, 'hibernate', read, write, signal(), (r) => states.push(r.state))
    expect(write).toHaveBeenCalledTimes(1)
    expect(states).toEqual(['uncertain', 'stopped'])
  }
})
it('checks stop requests between the read and the write', async () => {
  const control = new AbortController()
  const write = vi.fn()
  await execute(
    rows,
    'hibernate',
    async (id) => {
      control.abort()
      return session(id)
    },
    write,
    control.signal,
    (r) => expect(r.state).toBe('stopped'),
  )
  expect(write).not.toHaveBeenCalled()
})
it('retains the in-flight result when stopping a resume batch', async () => {
  const control = new AbortController()
  const results: Result[] = []
  const asleep = (id: string) => session(id, { status: 'hibernated' })
  const write = vi.fn(async (id: string) => {
    control.abort()
    return session(id)
  })
  await execute(
    candidates([asleep('a'), asleep('b')]),
    'resume',
    async (id) => asleep(id),
    write,
    control.signal,
    (r) => results.push(r),
  )
  expect(write).toHaveBeenCalledExactlyOnceWith('a', 'resume')
  expect(results.map((r) => r.state)).toEqual(['confirmed', 'stopped'])
})
