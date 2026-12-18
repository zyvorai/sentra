// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
// Email triggers are webhooks with kind "email" (agent-runtime/src/schedules.rs, mail.rs). The runtime validates senders
// again and its text is shown on refusal.

export interface WebhookBounds {
  max_runs?: number | null
  max_duration_secs?: number | null
  max_cost?: number | null
  max_no_progress?: number | null
}

export interface Webhook {
  id: string
  agent: string
  enabled: boolean
  created_at: string
  runs: number
  bounds?: WebhookBounds
  stopped_reason?: string | null
  events?: string[]
  kind?: string
  senders?: string[]
}

export type CreatedWebhook = Webhook & { secret: string }

export const MAX_SENDERS = 100
export const SIGNATURE_HEADER = 'x-zyvor-signature'

/** Only email triggers are managed here; other kinds are counted so the page can say how many it hides. */
export function splitWebhooks(all: Webhook[]): { email: Webhook[]; hidden: number } {
  const email = all.filter((w) => w.kind === 'email')
  return { email, hidden: all.length - email.length }
}

function validDomain(d: string): boolean {
  return (
    d.length <= 253 &&
    d.includes('.') &&
    d.split('.').every((l) => l.length > 0 && l.length <= 63 && !l.startsWith('-') && !l.endsWith('-') && /^[a-z0-9-]+$/.test(l))
  )
}

function validAddress(a: string): boolean {
  const at = a.indexOf('@')
  if (at < 1 || a.length > 254) return false
  const local = a.slice(0, at)
  return (
    local.length <= 64 &&
    !local.startsWith('.') &&
    !local.endsWith('.') &&
    !local.includes('..') &&
    /^[a-z0-9!#$%&'+/=?^_`{|}~.-]+$/.test(local) &&
    validDomain(a.slice(at + 1))
  )
}

/** Split a box of senders (commas, spaces or lines), lower-case, drop repeats, and say what is wrong with the first bad entry. */
export function parseSenders(input: string): { senders: string[]; error?: string } {
  const out: string[] = []
  for (const raw of input.split(/[\s,;]+/)) {
    const s = raw.trim().toLowerCase()
    if (!s) continue
    const ok = s.startsWith('@') ? validDomain(s.slice(1)) : validAddress(s)
    if (!ok) return { senders: out, error: `'${s}' must be an address (alice@example.com) or a domain (@example.com).` }
    if (!out.includes(s)) out.push(s)
  }
  if (out.length === 0) return { senders: out, error: 'Add at least one sender: an address or an @domain.' }
  if (out.length > MAX_SENDERS) return { senders: out, error: `At most ${MAX_SENDERS} senders.` }
  return { senders: out }
}

/** An optional whole-number cap on runs. Empty means no cap. */
export function parseMaxRuns(input: string): { value?: number; error?: string } {
  const t = input.trim()
  if (t === '') return {}
  if (!/^\d+$/.test(t) || Number(t) < 1 || Number(t) > 1_000_000) return { error: 'Whole number from 1 to 1000000, or leave empty.' }
  return { value: Number(t) }
}

export const ingressPath = (id: string) => `/v1/hooks/${id}`

/** One line for the bounds column. */
export function describeBounds(b: WebhookBounds | undefined): string {
  const parts: string[] = []
  if (b?.max_runs != null) parts.push(`${b.max_runs} runs`)
  if (b?.max_duration_secs != null) parts.push(`${b.max_duration_secs} s`)
  if (b?.max_cost != null) parts.push(`cost ${b.max_cost}`)
  if (b?.max_no_progress != null) parts.push(`${b.max_no_progress} runs without progress`)
  return parts.length ? parts.join(', ') : 'No limit set'
}
