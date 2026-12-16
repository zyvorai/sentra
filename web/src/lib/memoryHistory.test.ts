// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { describe, it, expect } from 'vitest'
import { describeChange, excerpt } from './memoryHistory'
import type { MemoryChange } from '../api/agentGateway'

const change = (over: Partial<MemoryChange>): MemoryChange => ({ seq: 1, at: '2026-12-16T10:00:00Z', op: 'add', redacted: false, ...over })
const entry = (text: string) => ({ id: 'i', text })

describe('describeChange', () => {
  it('shows an edit as before and after, and lets it be undone', () => {
    const v = describeChange(change({ op: 'edit', before: entry('likes tea'), after: entry('likes coffee') }))
    expect(v).toMatchObject({ title: 'Edited', detail: ['likes tea', 'likes coffee'], undoable: true })
  })

  it('shows what an add, a pin and an accepted suggestion involved', () => {
    expect(describeChange(change({ op: 'add', after: entry('new note') }))).toMatchObject({ title: 'Added', detail: ['new note'], undoable: true })
    expect(describeChange(change({ op: 'pin', before: entry('n'), after: entry('n') })).title).toBe('Pinned')
    expect(describeChange(change({ op: 'accept', after: entry('kept') })).title).toBe('Suggestion kept')
    expect(describeChange(change({ op: 'propose', after: entry('maybe') })).title).toBe('Suggestion proposed')
  })

  it('says a removal is final and holds no text, whatever the entry held', () => {
    for (const [op, title] of [['delete', 'Entry removed'], ['reject', 'Suggestion rejected'], ['expire', 'Entry expired']] as const) {
      const v = describeChange(change({ op, before: entry('SECRET'), after: entry('SECRET') }))
      expect(v.title).toBe(title)
      expect(v.undoable).toBe(false)
      expect(v.detail).toEqual([])
      expect(v.note).toContain('cannot be undone')
    }
  })

  it('shows nothing of an entry that has since been removed and offers no undo', () => {
    const v = describeChange(change({ op: 'edit', redacted: true, before: entry('SECRET'), after: entry('SECRET') }))
    expect(v).toMatchObject({ title: 'Edited', detail: [], undoable: false })
    expect(v.note).toContain('erased')
  })

  it('words the on/off switch by what it switched to', () => {
    expect(describeChange(change({ op: 'settings', enabled: true })).title).toBe('Memory switched on')
    expect(describeChange(change({ op: 'settings', enabled: false })).title).toBe('Memory switched off')
    expect(describeChange(change({ op: 'settings', enabled: false })).undoable).toBe(true)
  })

  it('falls back to the raw word for an operation a newer host adds', () => {
    expect(describeChange(change({ op: 'novel', after: entry('x') })).title).toBe('novel')
  })
})

describe('excerpt', () => {
  it('collapses whitespace and bounds long text', () => {
    expect(excerpt('a \n  b')).toBe('a b')
    expect(excerpt(null)).toBe('')
    const long = excerpt('x'.repeat(500))
    expect(long.length).toBe(160)
    expect(long.endsWith('…')).toBe(true)
  })
})
