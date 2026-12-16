// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { describe, it, expect } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { ChangeRow } from '../MemoryHistory'
import type { MemoryChange } from '../../api/agentGateway'

const base: MemoryChange = { seq: 4, at: '2026-12-16T10:00:00Z', op: 'edit', redacted: false, before: { id: 'i', text: 'old' }, after: { id: 'i', text: 'new' } }
const row = (c: MemoryChange) => renderToStaticMarkup(<ChangeRow change={c} busy={false} onUndo={() => {}} />)

describe('ChangeRow', () => {
  it('shows before and after and an undo button named for the change', () => {
    const html = row(base)
    expect(html).toContain('Before: old')
    expect(html).toContain('After: new')
    expect(html).toContain('Undo edited')
  })
  it('offers no undo for a removal and says why', () => {
    const html = row({ ...base, op: 'delete', redacted: true, before: null, after: null })
    expect(html).not.toContain('Undo')
    expect(html).toContain('cannot be undone')
  })
})
