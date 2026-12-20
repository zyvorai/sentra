// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { expect, it } from 'vitest'
import { briefing, mention, presence } from './liveBoard'
import type { SessionView } from '../api/agents'

it('includes older active sessions and limits ended outcomes to the window', () => {
  const runs = ['running','running','completed','failed','expired','cancelled','completed'].map((status,i) => ({
    status, waiting:i === 0, agent:i === 0 ? 'waiting-agent' : 'busy-agent',
    updated_at: i < 2 || i === 6 ? '2020-01-01' : '2026-01-01',
  } as SessionView))
  const rows = presence(runs, Date.parse('2026-01-01'))
  expect(rows[0].waiting).toBe(1)
  expect(rows[1]).toMatchObject({ running:1, completed:1, failed:2 })
  expect(briefing(rows)).not.toContain('-agent')
})

it('recognizes only an exact leading mention', () => {
  expect(mention(' @ops inspect', ['ops'])).toBe('ops')
  expect(mention('@op', ['ops'])).toBe('')
  expect(mention('inspect @ops', ['ops'])).toBe('')
})
