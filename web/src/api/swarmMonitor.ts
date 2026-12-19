// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { apiFetch } from './client'

// Only inspect a completed guest on explicit request. Bound the whole read,
// including unrelated event payloads, and release the stream on every exit.
export async function guestResult(id: string, signal: AbortSignal): Promise<unknown> {
  const response = await apiFetch('/api/sessions/' + encodeURIComponent(id) + '/events?after=0', {
    headers: { Accept: 'text/event-stream' }, signal, redirect: 'error',
  })
  if (!response.ok || response.headers.get('Content-Type')?.split(';')[0].trim() !== 'text/event-stream' || !response.body) {
    throw new Error('Events unavailable')
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let bytes = 0
  let pending = ''
  let previous = 0
  try {
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) throw new Error('Result missing')
      bytes += chunk.value.byteLength
      if (bytes > 2 * 1024 * 1024) throw new Error('Event history too large')
      pending += decoder.decode(chunk.value, { stream: true })
      const frames = pending.split(/\r?\n\r?\n/)
      pending = frames.pop()!
      for (const frame of frames) {
        const lines = frame.split(/\r?\n/).filter(line => line.startsWith('data:'))
        if (!lines.length) continue
        const event = JSON.parse(lines.map(line => line.slice(5).trimStart()).join('\n'))
        if (event.session_id !== id || !Number.isSafeInteger(event.seq) || event.seq <= previous) {
          throw new Error('Mismatched event')
        }
        previous = event.seq
        if (event.kind !== 'session.result') continue
        return event.data
      }
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
}

export async function leaderAnswer(id: string, signal: AbortSignal): Promise<string | null> {
  const data = await guestResult(id, signal)
  if (!data || typeof data !== 'object' || !('final' in data) || typeof data.final !== 'string' ||
    !data.final.trim() || Object.keys(data).length !== 1 || new TextEncoder().encode(data.final).length > 16384) return null
  return data.final
}
