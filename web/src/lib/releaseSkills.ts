// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import type { AgentManifest, SkillRecord } from '../api/agents'

type Catalog = { current: SkillRecord; versions: SkillRecord[] }
type Lookup = (name: string, signal: AbortSignal) => Promise<Catalog>
type Status =
  'Current' | 'Historical' | 'Version absent' | 'Unverified' | 'No exact pin' | 'Scope missing'
export interface PinResult {
  ref: string
  side: 'Live' | 'Candidate'
  status: Status
  scope?: string | null
  executables?: number
}

// A failed lookup cannot establish that a pin no longer exists. Share the
// lookup across both versions so they use the same evidence for each name.
export async function verifyPins(
  live: AgentManifest,
  candidate: AgentManifest,
  signal: AbortSignal,
  lookup: Lookup,
) {
  const refs = [live, candidate].flatMap((m, i) =>
    (m.skills ?? []).map((ref) => {
      const [name, version, ...rest] = ref.split('@')
      const valid = !!version && rest.length === 0 && /^[A-Za-z0-9_-][a-zA-Z0-9_.-]{0,79}$/.test(name)
      return {
        side: i === 0 ? ('Live' as const) : ('Candidate' as const),
        ref,
        name,
        version,
        valid,
        agentScope: m.skill_scope,
      }
    }),
  )
  const names = [...new Set(refs.filter((r) => r.valid).map((r) => r.name))]
  const catalogs = new Map<string, Catalog>()
  let cursor = 0
  async function worker() {
    while (!signal.aborted && cursor < names.length) {
      const name = names[cursor++]
      try {
        const result = await lookup(name, signal)
        if (
          result.current.name === name &&
          result.versions.every((v) => v.name === name && Array.isArray(v.files)) &&
          Array.isArray(result.current.files)
        )
          catalogs.set(name, result)
      } catch {
        /* Keep other results and mark only this name unverified. */
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, names.length) }, worker))
  if (signal.aborted) return []
  return refs.map(({ side, ref, name, version, valid, agentScope }): PinResult => {
    const entry = catalogs.get(name)
    if (!valid) return { side, ref, status: 'No exact pin' }
    if (!entry) return { side, ref, status: 'Unverified' }
    const record = [entry.current, ...entry.versions].find((v) => v.version === version)
    if (!record) return { side, ref, status: 'Version absent' }
    const status =
      record.scope && !agentScope?.trim()
        ? 'Scope missing'
        : entry.current.version === version
          ? 'Current'
          : 'Historical'
    return {
      side,
      ref,
      status,
      scope: record.scope,
      executables: record.files.filter((f) => f.executable).length,
    }
  })
}
