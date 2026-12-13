// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import type { ThreadMessage } from '../api/agentGateway'
import { ROLE_LABEL } from './threads'

export const PAGE_SIZE = 100
export const MAX_SELECTION = 20
export const MAX_EXPORT = 128 * 1024

// Request one extra row to distinguish a full final page from a continuation.
// Sequence numbers belong to the server and need not be contiguous.
export function readPage(items: ThreadMessage[], after: number, thread: string) {
  let cursor = after
  for (const message of items) {
    if (!Number.isSafeInteger(message.seq) || message.seq <= cursor ||
      (message.thread_id != null && message.thread_id !== thread)) {
      throw new Error('Unexpected conversation response. Refresh this page.')
    }
    cursor = message.seq
  }
  const rows = items.slice(0, PAGE_SIZE)
  return { rows, next: items.length > PAGE_SIZE ? rows[PAGE_SIZE - 1].seq : null }
}

export type Page = ReturnType<typeof readPage>
export interface Filters {
  query: string
  role: string
  linked: boolean
}

export function matching(rows: ThreadMessage[], filters: Filters) {
  const text = filters.query.trim().normalize('NFKC').toLowerCase()
  return rows.filter(m => (!filters.role || m.role === filters.role)
    && (!filters.linked || !!m.session_id)
    && (!text || m.text.normalize('NFKC').toLowerCase().includes(text)))
}

export interface Excerpt {
  seq: number
  role: ThreadMessage['role']
  original: string
  text: string
}

export function toggleExcerpt(list: Excerpt[], m: ThreadMessage) {
  if (list.some(x => x.seq === m.seq)) return list.filter(x => x.seq !== m.seq)
  if (list.length >= MAX_SELECTION) return list
  return [...list, { seq: m.seq, role: m.role, original: m.text, text: m.text }]
    .sort((a,b) => a.seq - b.seq)
}

export function renderExcerpts(list: Excerpt[], format: 'json' | 'txt') {
  // Only these fields leave the page. Never serialize draft objects directly.
  const items = list.map(x => ({
    seq: x.seq, role: x.role, edited: x.text !== x.original, text: x.text,
  }))
  const text = format === 'json'
    ? JSON.stringify({ schema: 'sentra.excerpts.v1', items }, null, 2)
    : items.map(x => {
      const header = '#' + x.seq + ' · ' + ROLE_LABEL[x.role] + (x.edited ? ' · edited' : '')
      return header + '\n' + x.text.split(/\r\n?|\n|\u2028|\u2029/).map(line => '> ' + line).join('\n')
    }).join('\n\n')
  const bytes = new TextEncoder().encode(text).length
  const error = !items.length || items.length > MAX_SELECTION ? 'Choose 1–20 excerpts.'
    : items.some(x => !x.text.trim()) ? 'Edit or remove empty excerpts.'
    : bytes > MAX_EXPORT ? 'Shorten the selection to fit 128 KiB.' : ''
  return { bytes, text, error }
}
