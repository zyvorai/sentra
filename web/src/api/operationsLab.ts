// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { apiFetch } from './client'
import type { SessionView } from './agents'
import type { proposal } from '../lib/operationsLab'

export type Ticket = ReturnType<typeof proposal>
export type Seat = { ticket: Ticket; run?: SessionView; error?: string }

export async function admit(ticket: Ticket): Promise<Seat> {
  try {
    const response = await apiFetch('/api/sessions/verified', { method: 'POST', redirect: 'error',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(ticket) })
    if (!response.ok) return { ticket, error: response.status === 412 ? 'Deployment changed. Refresh the page.' :
      'Admission returned HTTP ' + response.status }
    const run: SessionView = await response.json()
    if (!run.id || run.agent !== ticket.request.agent || run.request_id !== ticket.request.request_id ||
        run.agent_version !== ticket.expected_digest_sha256.slice(0, 12)) throw new Error()
    return { ticket, run }
  } catch {
    return { ticket, error: 'Unconfirmed start. Check live sessions before retrying.' }
  }
}
