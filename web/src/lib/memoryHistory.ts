// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import type { MemoryChange } from '../api/agentGateway'

const REMOVALS = new Set(['delete', 'reject', 'expire'])
const SHOWN = 160

/** A bounded one-line excerpt of an entry's text. */
export function excerpt(text: string | undefined | null): string {
  const t = (text ?? '').replace(/\s+/g, ' ').trim()
  return t.length > SHOWN ? t.slice(0, SHOWN - 1) + '…' : t
}

export interface ChangeView {
  /** A short sentence for what happened. */
  title: string
  /** The text involved, when the history still holds it. */
  detail: string[]
  /** Why there is nothing to show or to undo, when that is so. */
  note: string
  undoable: boolean
}

/** What a change says, in words, and whether it can be undone. A removal or a redacted entry holds no text and cannot be undone. */
export function describeChange(c: MemoryChange): ChangeView {
  const before = excerpt(c.before?.text)
  const after = excerpt(c.after?.text)
  if (REMOVALS.has(c.op)) {
    const title = c.op === 'reject' ? 'Suggestion rejected' : c.op === 'expire' ? 'Entry expired' : 'Entry removed'
    return { title, detail: [], note: 'Its text was erased and this cannot be undone.', undoable: false }
  }
  const gone = c.redacted
  const redacted = gone ? 'This entry has since been removed, so its text was erased and there is nothing to restore.' : ''
  const titles: Record<string, string> = {
    add: 'Added', propose: 'Suggestion proposed', edit: 'Edited', accept: 'Suggestion kept', pin: 'Pinned', unpin: 'Unpinned', expiry: 'Expiry changed',
  }
  if (c.op === 'settings') {
    return { title: c.enabled ? 'Memory switched on' : 'Memory switched off', detail: [], note: '', undoable: true }
  }
  const title = titles[c.op] ?? c.op
  const detail = gone ? [] : c.op === 'edit' ? [before, after].filter(Boolean) : [after || before].filter(Boolean)
  return { title, detail, note: redacted, undoable: !gone }
}

/** Group sizes for "show more": the newest first, a page at a time. */
export const PAGE = 20
