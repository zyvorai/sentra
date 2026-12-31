// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

export type VmRow = {
  name: string
  state: string
  cpus: number
  memory: number
}

export type FabricEvent = {
  id: string
  event_type: string
  vm_name: string
  detail?: string | null
  timestamp: string
}

const RECENT_LIMIT = 5

/** Returns a clean http(s) base URL, or throws with a message for the user. */
export function normalizeEndpoint(input: string): string {
  const text = input.trim()
  const url = new URL(text.includes('://') ? text : `http://${text}`)
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('Endpoint must start with http:// or https://')
  }
  if (url.username || url.password) {
    throw new Error('Endpoint must not contain a user name or password')
  }
  if (url.search || url.hash) {
    throw new Error('Endpoint must not contain a query or fragment')
  }
  return url.href.replace(/\/+$/, '')
}

/** True when a token sent to this endpoint would cross the network unencrypted. */
export function isPlainRemote(endpoint: string): boolean {
  try {
    const url = new URL(normalizeEndpoint(endpoint))
    const loopback = /^(localhost|\[::1\]|127(\.\d+){3})$/.test(url.hostname)
    return url.protocol === 'http:' && !loopback
  } catch {
    return false
  }
}

/** True when `token` was last used with a different server. */
export function tokenBelongsElsewhere(
  used: { origin: string; token: string } | null,
  endpoint: string,
  token: string,
): boolean {
  return !!token && used?.token === token && used.origin !== new URL(endpoint).origin
}

export function addRecent(recent: string[], endpoint: string): string[] {
  return [endpoint, ...recent.filter((e) => e !== endpoint)].slice(0, RECENT_LIMIT)
}

export function parseRecent(stored: string | null): string[] {
  try {
    const value: unknown = JSON.parse(stored ?? '[]')
    if (!Array.isArray(value)) return []
    return value
      .filter((e): e is string => typeof e === 'string')
      .slice(0, RECENT_LIMIT)
  } catch {
    return []
  }
}

export function filterVms(vms: VmRow[], query: string): VmRow[] {
  const q = query.trim().toLowerCase()
  return vms
    .filter((vm) => `${vm.name} ${vm.state}`.toLowerCase().includes(q))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
}

export function stateCounts(vms: VmRow[]): [string, number][] {
  const counts = new Map<string, number>()
  for (const vm of vms) counts.set(vm.state, (counts.get(vm.state) ?? 0) + 1)
  return [...counts].sort(([a], [b]) => a.localeCompare(b))
}

export function filterEvents(events: FabricEvent[], query: string): FabricEvent[] {
  const q = query.trim().toLowerCase()
  return events.filter((ev) =>
    `${ev.vm_name} ${ev.event_type} ${ev.detail ?? ''}`.toLowerCase().includes(q),
  )
}
