// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { listVMs } from './vm'
import { apiGet } from './client'
import { getRuntimeCapabilities, listMigrations } from './migrations'
import type { Evidence } from '../lib/cutover'

export async function readEvidence(): Promise<Evidence> {
  const at = Date.now()
  const [host, jobs, runtime, inventory] = await Promise.allSettled([
    apiGet<{ checks: NonNullable<Evidence['checks']> }>('/api/migrations/readiness'),
    listMigrations(), getRuntimeCapabilities(), listVMs(),
  ])
  const checks = host.status === 'fulfilled' ? host.value?.checks : undefined
  const migrations = jobs.status === 'fulfilled' ? jobs.value : undefined
  const capabilities = runtime.status === 'fulfilled' ? runtime.value?.migration : undefined
  return {
    at,
    inventory: inventory.status === 'fulfilled' && Array.isArray(inventory.value) ? inventory.value.filter(v => v?.name) : undefined,
    checks: Array.isArray(checks) && checks.every(c => typeof c?.name === 'string') ? checks : undefined,
    migrations: Array.isArray(migrations) && migrations.every(m => !!m?.vm_name && typeof m.vm_name === 'string')
      ? migrations : undefined,
    capabilities: Array.isArray(capabilities) ? capabilities.filter(c => typeof c?.backend === 'string' &&
      Array.isArray(c.transports) && c.transports.every(t => typeof t === 'string' && t.trim())) : undefined,
  }
}
