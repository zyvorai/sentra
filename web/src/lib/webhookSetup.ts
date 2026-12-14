// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import type { DemoInfo, TriggerItem } from '../api/agents'

export interface Catalog {
  demos: DemoInfo[]
  hooks: TriggerItem[]
}
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
export function validHook(row: TriggerItem) {
  return row.kind === 'webhook' && uuid.test(row.id) && row.hook === '/v1/triggers/' + row.id + '/hook'
}

export function catalog(demos: DemoInfo[], items: TriggerItem[]): Catalog {
  if (
    !Array.isArray(items) ||
    !Array.isArray(demos) ||
    demos.some((d) => !d.id || !Array.isArray(d.accepts) || !Number.isSafeInteger(d.max_bytes))
  )
    throw new Error('Incomplete catalog')
  const hooks = items
    .filter((t) => t.kind === 'webhook')
    .map(({ id, kind, enabled, use_case, runs, last_run_at, last_error, hook }) => ({
      id,
      kind,
      enabled,
      use_case,
      runs,
      last_run_at,
      hook,
      last_error: last_error ? 'Failed' : null,
    }))
  return { demos, hooks }
}

export function limits(demo: DemoInfo) {
  return Math.min(64 * 1024 * 1024, demo.max_bytes)
}
export function plan(data: Catalog, id: string) {
  const demo = data.demos.find((d) => d.id === id)
  if (!demo || !demo.accepts.length || demo.max_bytes <= 0) return null
  const existing = data.hooks
    .filter((h) => h.use_case === id && h.enabled)
    .map((h) => h.id)
    .sort()
  return {
    demo,
    existing,
    body: { kind: 'webhook' as const, use_case: id },
    fingerprint: JSON.stringify([
      demo.id,
      demo.title,
      demo.description,
      demo.max_bytes,
      demo.accepts,
      demo.model,
      existing,
    ]),
  }
}
export type Plan = NonNullable<ReturnType<typeof plan>>

export function activation(row: TriggerItem & { secret?: string }, review: Plan) {
  if (
    !row ||
    !validHook(row) ||
    row.enabled !== true ||
    row.use_case !== review.demo.id ||
    review.existing.includes(row.id) ||
    typeof row.secret !== 'string' ||
    !/^[a-f0-9]{64}$/.test(row.secret)
  )
    throw new Error('Unexpected webhook response')
  return { secret: row.secret, hook: catalog([review.demo], [row]).hooks[0] }
}

// Never serialize the trigger object. Creation responses carry a one-time secret.
export function senderConfig(row: TriggerItem, demo: DemoInfo) {
  if (
    !validHook(row) ||
    !row.enabled ||
    row.use_case !== demo.id ||
    !demo.accepts.length ||
    !Number.isSafeInteger(demo.max_bytes) ||
    demo.max_bytes <= 0
  )
    throw new Error('Invalid webhook configuration')
  return { format: 'sentra-webhook/1', hook: row.hook, accepts: demo.accepts, max_bytes: limits(demo) }
}

export function health(row: TriggerItem, demo?: DemoInfo) {
  if (!row.enabled) return 'Disabled'
  if (!demo) return 'Use case missing'
  if (!validHook(row)) return 'Check endpoint'
  if (row.last_error) return 'Last run failed'
  if (row.runs > 0) return 'Last run succeeded'
  return 'No successful runs'
}
