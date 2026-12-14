// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import type { DemoInfo, TriggerItem } from '../api/agents'
import { forecast } from './schedulePlan'

export interface Draft {
  useCase: string
  dir: string
  mode: 'interval' | 'cron'
  interval: string
  cron: string
}
export interface Catalog {
  demos: DemoInfo[]
  items: TriggerItem[]
  watch_root_configured: boolean
}
export const defaults: Draft = {
  useCase: '',
  dir: '',
  mode: 'interval',
  interval: '30',
  cron: '0 9 * * 1-5',
}

export function planFolder(draft: Draft, catalog: Catalog, now: number) {
  const demo = catalog.demos.find((d) => d.id === draft.useCase)
  if (
    !demo ||
    !Array.isArray(demo.accepts) ||
    !demo.accepts.length ||
    !Number.isSafeInteger(demo.max_bytes) ||
    demo.max_bytes <= 0
  )
    throw new Error('Select a use case with file support.')
  if (!catalog.watch_root_configured)
    throw new Error('Folder watches are disabled. Configure ZYVOR_AGENT_WATCH_ROOT on the runtime.')
  const dir = draft.dir
  if (!/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,63}$/.test(dir))
    throw new Error(
      'Enter one folder name of up to 64 letters, digits, underscores, dots or hyphens. A leading dot is not allowed.',
    )
  const seconds = Number(draft.interval)
  if (draft.mode === 'interval' && (!/^\d+$/.test(draft.interval) || seconds < 5 || seconds > 86400))
    throw new Error('Choose a whole interval from 5 to 86400 seconds.')
  const cron = draft.cron.trim().replace(/\s+/g, ' ')
  const preview = draft.mode === 'cron' ? forecast(cron, now) : null
  const next = preview?.next ?? Array.from({ length: 5 }, (_, i) => now + (i + 1) * seconds * 1000)
  const body = {
    use_case: demo.id,
    kind: 'folder' as const,
    dir,
    ...(preview ? { cron } : { interval_seconds: seconds }),
  }
  const shared = catalog.items.filter((t) => t.kind === 'folder' && t.dir === dir && t.enabled)
  const duplicate = shared.some((t) => t.use_case === demo.id)
  const fingerprint = JSON.stringify([
    body,
    demo.title,
    demo.description,
    demo.max_bytes,
    demo.accepts,
    demo.model,
    shared.map((t) => [t.id, t.use_case, t.cron, t.interval_seconds]).sort(),
  ])
  return { body, next, duplicate, shared, demo, fingerprint }
}
export type Plan = ReturnType<typeof planFolder>

export function matchesPlan(created: TriggerItem, plan: Plan) {
  const b = plan.body
  return (
    !!created?.id &&
    created.enabled === true &&
    created.kind === 'folder' &&
    created.dir === b.dir &&
    created.use_case === b.use_case &&
    (created.cron ?? undefined) === ('cron' in b ? b.cron : undefined) &&
    (created.interval_seconds ?? undefined) ===
      ('interval_seconds' in b ? b.interval_seconds : undefined)
  )
}

export type Sample = Pick<File, 'name' | 'size' | 'lastModified'>
export const sampleLimit = 200
// Rust orders UTF-8 file names by bytes. Locale-aware sorting would change scan batches.
function compareBytes(a: Uint8Array, b: Uint8Array) {
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] - b[i]
  return a.length - b.length
}
export function simulate(samples: Sample[], demo: DemoInfo, now: number) {
  if (samples.length > sampleLimit) throw new Error('Too many sample files')
  const encoder = new TextEncoder()
  const sorted = samples
    .map((sample) => ({ sample, bytes: encoder.encode(sample.name) }))
    .sort((a, b) => compareBytes(a.bytes, b.bytes))
  const names = new Set<string>()
  let slots = 0
  const rows = sorted.map(({ sample }) => {
    const { name, size, lastModified } = sample
    const dot = name.lastIndexOf('.')
    const ext = dot < 0 ? '' : name.slice(dot + 1).replace(/[A-Z]/g, (c) => c.toLowerCase())
    let reason = ''
    if (names.has(name)) reason = 'Duplicate sample name'
    else if (name.startsWith('.')) reason = 'Hidden file'
    else if (!demo.accepts.includes(ext)) reason = 'Unsupported extension'
    else if (Math.floor(now / 1000) - Math.floor(lastModified / 1000) < 2) reason = 'Still settling'
    names.add(name)
    if (reason) return { name, size, scan: null, reason }
    // The runtime remembers empty and oversized files and charges both a scan slot.
    const scan = Math.floor(slots++ / 5) + 1
    return {
      name,
      size,
      scan,
      reason: size === 0 ? 'Empty file' : size > demo.max_bytes ? 'Over size limit' : '',
    }
  })
  const eligible = rows.filter((r) => !r.reason).length
  return {
    rows,
    eligible,
    ignored: rows.length - slots,
    skipped: slots - eligible,
    scans: Math.ceil(slots / 5),
  }
}
