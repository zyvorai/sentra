// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import type { AgentRecord, SkillRecord } from '../api/agents'

export const maxSkills = 16
export const pin = (s: SkillRecord) => s.name + '@' + s.version
export const mount = (s: SkillRecord) =>
  '/opt/zyvor/' + (s.scope ? 'skills-scoped/' : 'skills/') + s.name

export function selectionProblems(skills: SkillRecord[], scope: string) {
  const issues: string[] = []
  if (skills.length > maxSkills) issues.push('Select at most 16 skills.')
  if (new Set(skills.map((s) => s.name)).size !== skills.length)
    issues.push('Select only one version of each skill.')
  if (skills.some((s) => !s.name || s.name.includes('@') || !s.version || s.version.includes('@')))
    issues.push('Each skill needs an exact name and version.')
  if (skills.some((s) => s.scope) && !scope.trim())
    issues.push('Enter the agent skill scope for scoped skills.')
  return issues
}

export function replacePin(skills: SkillRecord[], record: SkillRecord) {
  if (skills.some((s) => s.name === record.name))
    return skills.map((s) => (s.name === record.name ? record : s))
  return [...skills, record]
}

export function inventory(skills: SkillRecord[]) {
  const files = skills.flatMap((s) => s.files)
  return {
    files: files.length,
    bytes: files.reduce((n, f) => n + f.size, 0),
    executables: files.filter((f) => f.executable).length,
    scoped: skills.filter((s) => s.scope).length,
  }
}

export function findSkills(skills: SkillRecord[], search: string, filter: string) {
  const term = search.trim().toLowerCase()
  return skills.filter(
    (s) =>
      (!filter ||
        (filter === 'base' && !s.scope) ||
        (filter === 'scoped' && s.scope) ||
        (filter === 'executable' && s.files.some((f) => f.executable))) &&
      [s.name, s.description, s.scope, ...s.files.map((f) => f.path)].some((t) =>
        t?.toLowerCase().includes(term),
      ),
  )
}

// The catalog contains file metadata only. Equal size and mode cannot
// establish that two versions contain the same bytes.
export function changes(before: SkillRecord, after: SkillRecord) {
  const oldFiles = new Map(before.files.map((f) => [f.path, f]))
  const newFiles = new Map(after.files.map((f) => [f.path, f]))
  return [...new Set([...oldFiles.keys(), ...newFiles.keys()])].sort().flatMap((path) => {
    const a = oldFiles.get(path),
      b = newFiles.get(path)
    if (a && b && a.size === b.size && a.executable === b.executable) return []
    return [{ path, before: a, after: b }]
  })
}

export function dependencies(agents: AgentRecord[], catalog: SkillRecord[]) {
  const current = new Map(catalog.map((s) => [s.name, s.version]))
  return agents.flatMap((agent) =>
    (agent.manifest.skills ?? []).map((ref) => {
      const [name, version] = ref.split('@')
      const latest = current.get(name)
      const state = !latest
        ? 'absent'
        : !version
          ? 'unpinned'
          : version === latest
            ? 'current'
            : 'different'
      return { agent: agent.name, owner: agent.manifest.owner, name, version, latest, state }
    }),
  )
}
