// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { expect, it, vi } from 'vitest'
import { apiFetch } from './client'
import { leaderAnswer } from './swarmMonitor'

vi.mock('./client', () => ({ apiFetch: vi.fn() }))

function frame(data: unknown, id = 'one', seq = 1, kind = 'session.result') {
  return 'data: ' + JSON.stringify({ kind, data, session_id: id, seq }) + '\r\n\r\n'
}
function serve(raw: string, type = 'text/event-stream', split = false) {
  const bytes = new TextEncoder().encode(raw)
  const cancel = vi.fn()
  const stream = new ReadableStream({
    start(controller) {
      if (split) for (const byte of bytes) controller.enqueue(Uint8Array.of(byte))
      else controller.enqueue(bytes)
    },
    cancel,
  })
  vi.mocked(apiFetch).mockResolvedValueOnce(new Response(stream, { headers: { 'Content-Type': type } }))
  return cancel
}
const read = () => leaderAnswer('one', new AbortController().signal)

it('decodes fragmented SSE and Unicode and closes the result stream', async () => {
  const cancel = serve(': heartbeat\r\n\r\n' + frame({}, 'one', 1, 'tool') +
    frame({ final: 'Review ✓' }, 'one', 3), 'text/event-stream; charset=utf-8', true)
  await expect(read()).resolves.toBe('Review ✓')
  expect(cancel).toHaveBeenCalled()
})

it('never treats pending messages or oversized output as a final decision', async () => {
  for (const data of [{ messages: [] }, { final: 'answer', messages: [] }, { final: ' ' }, { final: 'x'.repeat(16385) }]) {
    serve(frame(data))
    await expect(read()).resolves.toBeNull()
  }
})

it('refuses a mismatched session, replayed sequence or an oversized event stream', async () => {
  for (const data of [frame({ final: 'other' }, 'two'), frame({}, 'one', 1, 'log') + frame({ final: 'answer' }),
    'x'.repeat(2 * 1024 * 1024 + 1)]) {
    const cancel = serve(data)
    await expect(read()).rejects.toThrow()
    expect(cancel).toHaveBeenCalled()
  }
})
