// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import type { AgentManifest, AgentRecord, SessionView } from '../api/agents'
import { TERMINAL } from './agentOverview'

type Rule = NonNullable<AgentManifest['egress_rules']>[number]

// Sort object keys without emitting unrecognized field values in the UI.
function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (value && typeof value === 'object')
    return (
      '{' +
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => JSON.stringify(k) + ':' + canonical(v))
        .join(',') +
      '}'
    )
  return JSON.stringify(value)
}

function ruleIndex(rules: Rule[] = []) {
  const map = new Map<string, string>()
  for (const rule of rules) {
    const { host, methods, path_prefixes, max_body_bytes, ...extra } = rule
    const name = host
      .trim()
      .toLowerCase()
      .replace(/^\.+|\.+$/g, '')
    const verbs = [...new Set(methods?.map((m) => m.toUpperCase()))].sort()
    const paths = [...new Set(path_prefixes)].sort()
    const key = canonical([name, verbs, paths, max_body_bytes, extra])
    const parts = [
      name,
      verbs.join(', ') || 'any method',
      paths.join(', ') || 'any path',
      max_body_bytes == null ? 'no body limit' : max_body_bytes + ' bytes',
    ]
    if (Object.keys(extra).length) parts.push('additional conditions hidden')
    map.set(key, parts.join(' · '))
  }
  return map
}

export function ruleDelta(before: AgentManifest, after: AgentManifest) {
  const left = ruleIndex(before.egress_rules),
    right = ruleIndex(after.egress_rules)
  return {
    removed: [...left].filter(([key]) => !right.has(key)).map(([, text]) => text),
    added: [...right].filter(([key]) => !left.has(key)).map(([, text]) => text),
  }
}

export function skillDelta(before: AgentManifest, after: AgentManifest) {
  const index = (m: AgentManifest) => new Map((m.skills ?? []).map((ref) => [ref.split('@')[0], ref]))
  const a = index(before),
    b = index(after)
  return [...new Set([...a.keys(), ...b.keys()])]
    .sort()
    .filter((name) => a.get(name) !== b.get(name))
    .map((name) => ({
      before: a.get(name) ?? '—',
      after: b.get(name) ?? '—',
      kind: !a.has(name) ? 'Skill added' : !b.has(name) ? 'Skill removed' : 'Skill version',
    }))
}

// Compare any additional runtime fields without printing opaque values (which
// may contain command text, internal addresses or authentication material).
export function hiddenChanges(a: AgentManifest, b: AgentManifest) {
  function remainder(m: AgentManifest) {
    const copy: Record<string, unknown> = { ...m }
    for (const key of [
      'template',
      'runtime',
      'runtime_port',
      'owner',
      'credentials',
      'egress_allow_hosts',
      'allow_private_networks',
      'warm_pool_size',
      'max_concurrent_sessions',
      'ttl_seconds',
      'idle_hibernate_seconds',
      'sequence',
      'guardrails',
      'home_volume',
      'cell_backend',
      'resources',
      'gpus',
      'confidential',
      'skills',
      'skill_scope',
      'egress_mode',
      'egress_rules',
      'dlp',
      'egress_approval_timeout_seconds',
    ])
      delete copy[key]
    return copy
  }
  const left = remainder(a),
    right = remainder(b)
  return [...new Set([...Object.keys(left), ...Object.keys(right)])].filter(
    (k) => canonical(left[k]) !== canonical(right[k]),
  ).length
}

export function activeInventory(agent: string, sessions: SessionView[], records: AgentRecord[]) {
  const known = new Set(records.filter((r) => r.name === agent).map((r) => r.version))
  const groups = new Map<string, SessionView[]>()
  for (const s of sessions) {
    if (s.agent !== agent || TERMINAL.includes(s.status)) continue
    const group = groups.get(s.agent_version) ?? []
    group.push(s)
    groups.set(s.agent_version, group)
  }
  return [...groups].map(([version, items]) => ({
    version,
    known: known.has(version),
    count: items.length,
    hibernated: items.filter((s) => s.status === 'hibernated').length,
    latest: items.reduce((a, b) => (Date.parse(a.created_at) > Date.parse(b.created_at) ? a : b)).id,
  }))
}

export function demand(raw: string) {
  return /^\d{1,5}$/.test(raw) ? Number(raw) : null
}

// The runtime applies max_concurrent_sessions across all non-terminal
// sessions with this agent name, including older deployments.
export function capacity(m: AgentManifest, active: number, requested: number) {
  const cap = m.max_concurrent_sessions
  const headroom = cap == null ? null : Math.max(0, cap - active)
  const accepted = Math.min(requested, headroom ?? requested)
  const warm = m.warm_pool_size ?? 0
  const cells = BigInt(accepted) + BigInt(warm)
  return {
    active,
    requested,
    headroom,
    accepted,
    blocked: requested - accepted,
    over: cap == null ? 0 : Math.max(0, active - cap),
    cells: String(cells),
    cpu: m.resources ? String(cells * BigInt(m.resources.vcpus)) : null,
    memory: m.resources ? String(cells * BigInt(m.resources.memory_mib)) : null,
    gpu: String(BigInt(accepted) * BigInt(m.gpus ?? 0)),
  }
}

export function waves(
  live: AgentManifest,
  next: AgentManifest,
  active: number,
  starts: number,
  rollback: number,
) {
  const candidate = capacity(next, active, starts)
  return {
    baseline: capacity(live, active, starts),
    candidate,
    rollback: capacity(live, active + candidate.accepted, rollback),
  }
}
