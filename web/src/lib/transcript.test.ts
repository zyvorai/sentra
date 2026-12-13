// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { expect, it } from 'vitest'
import type { ThreadMessage } from '../api/agentGateway'
import { matching, readPage, renderExcerpts, toggleExcerpt, type Excerpt } from './transcript'

const message = (seq: number): ThreadMessage => ({
  id: 'internal-' + seq, thread_id: 'private-thread', seq, role: 'assistant', text: 'Invoice ' + seq,
  session_id: 'private-run', created_at: '2026-01-01',
})
const rows = Array.from({ length: 101 }, (_, i) => message(2*i + 1))

it('keeps the lookahead row for the next request even with sequence gaps', () => {
  const first = readPage(rows, 0, 'private-thread')
  expect(first.rows).toHaveLength(100)
  expect(first.next).toBe(199)
  expect(readPage(rows.slice(100), 199, 'private-thread')).toEqual({ rows: [message(201)], next: null })
})

it('avoids empty continuations on exact boundaries', () => {
  expect(readPage(rows.slice(0,100), 0, 'private-thread').next).toBeNull()
  expect(readPage([], 0, 'private-thread').next).toBeNull()
})

it('rejects duplicate, stale, unsafe and foreign records', () => {
  for (const items of [[message(2), message(2)], [message(1)], [message(1e20)], [message(4), message(3)]]) {
    expect(() => readPage(items, 1, 'private-thread')).toThrow()
  }
  expect(() => readPage(rows, 0, 'other')).toThrow()
})

it('combines role, normalized literal search and run filters', () => {
  const items = [message(1), { ...message(2), session_id: null }, { ...message(3), role: 'system' as const }]
  expect(matching(items, { role: 'assistant', query: ' ＩＮＶＯＩＣＥ ', linked: true })).toEqual([items[0]])
  expect(matching(items, { role: '', query: '.*', linked: false })).toEqual([])
})

it('keeps a bounded chronological selection without changing source rows', () => {
  let selected: Excerpt[] = []
  for (let i = 21; i >= 1; i--) selected = toggleExcerpt(selected, message(i))
  expect(selected).toHaveLength(20)
  expect(selected[0].seq).toBe(2)
  expect(toggleExcerpt(selected, message(2))).toHaveLength(19)
  expect(selected[0]).not.toHaveProperty('session_id')
})

it('exports edited text without original text or identifiers', () => {
  const selected = toggleExcerpt([], message(1))
  selected[0].text = 'safe\n#2 fake'
  const output = renderExcerpts(selected, 'json')
  expect(JSON.parse(output.text).items).toEqual([{ seq: 1, role: 'assistant', text: 'safe\n#2 fake', edited: true }])
  expect(output.text).not.toMatch(/Invoice|private-|internal-/)
  expect(renderExcerpts(selected, 'txt').text).toContain('> safe\n> #2 fake')
})

it('counts UTF-8 bytes and rejects blank or oversized exports', () => {
  const selected = toggleExcerpt([], message(2))
  selected[0].text = ' '
  expect(renderExcerpts(selected, 'txt').error).toMatch(/empty/)
  selected[0].text = '界'.repeat(50000)
  expect(renderExcerpts(selected, 'json').error).toMatch(/128/)
  expect(renderExcerpts([], 'txt').error).toBeTruthy()
})
