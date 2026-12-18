// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import type { AgentManifest } from '../api/agents'

export interface RuleDraft {
  host: string
  methods: string
  paths: string
  bytes: string
}
type Checks = Required<Pick<NonNullable<AgentManifest['guardrails']>, 'injection' | 'pii'>>
export interface Controls extends Checks {
  mode: NonNullable<AgentManifest['egress_mode']>
  timeout: string
  dlp: boolean
  writes: string
  calls: string
  repeats: string
  rules: RuleDraft[]
}
export const initialControls: Controls = {
  mode: 'deny',
  timeout: '',
  dlp: false,
  injection: 'off',
  pii: 'off',
  writes: '',
  calls: '',
  repeats: '',
  rules: [],
}
export const emptyRule: RuleDraft = { host: '', methods: '', paths: '', bytes: '' }

function numberField(raw: string, label: string, problems: string[], min = 1, max = 4294967295) {
  const text = raw.trim()
  if (!text) return undefined
  const n = Number(text)
  if (!/^\d+$/.test(text) || n < min || n > max) {
    problems.push(label + ' must be a whole number from ' + min + ' to ' + max + '.')
    return undefined
  }
  return n
}

function hostKey(host: string) {
  return host
    .trim()
    .toLowerCase()
    .replace(/^\.+|\.+$/g, '')
}

// Keep rules attached to explicit entries in the editor. Removing a host must
// never silently move a rule to the next item or discard it on submission.
export function compileControls(c: Controls, hosts: string[]) {
  const problems: string[] = []
  const fields: Partial<AgentManifest> = {}
  if (c.mode !== 'deny') fields.egress_mode = c.mode
  if (c.dlp) fields.dlp = true
  const timeout = numberField(c.timeout, 'Approval timeout', problems, 5, 240)
  if (timeout) fields.egress_approval_timeout_seconds = timeout
  const max_writes = numberField(c.writes, 'Write threshold', problems)
  const max_tool_calls = numberField(c.calls, 'Request limit', problems)
  const max_repeats = numberField(c.repeats, 'Repeat threshold', problems, 2)
  if (max_writes || max_tool_calls || max_repeats) {
    fields.sequence = {
      ...(max_writes && { max_writes }),
      ...(max_tool_calls && { max_tool_calls }),
      ...(max_repeats && { max_repeats }),
    }
  }
  if (c.injection !== 'off' || c.pii !== 'off')
    fields.guardrails = { injection: c.injection, pii: c.pii }
  const allowed = new Set(hosts.map(hostKey).filter(Boolean))
  const rules = c.rules.map((r, i) => {
    const label = 'Rule ' + (i + 1)
    const host = hostKey(r.host)
    if (!allowed.has(host)) problems.push(label + ' needs a host from the current allowlist.')
    const methods = [
      ...new Set(
        r.methods
          .split(/[\s,]+/)
          .filter(Boolean)
          .map((m) => m.toUpperCase()),
      ),
    ]
    if (methods.some((m) => !/^[A-Z]+$/.test(m)))
      problems.push(label + ' methods must contain only letters.')
    const path_prefixes = [
      ...new Set(
        r.paths
          .split('\n')
          .map((p) => p.trim())
          .filter(Boolean),
      ),
    ]
    if (path_prefixes.some((p) => !p.startsWith('/')))
      problems.push(label + ' path prefixes must start with /.')
    const max_body_bytes = numberField(
      r.bytes,
      label + ' body limit',
      problems,
      1,
      Number.MAX_SAFE_INTEGER,
    )
    if (!methods.length && !path_prefixes.length && !r.bytes.trim())
      problems.push(
        label + ' needs a method, path prefix or body limit. Remove the rule for unrestricted requests.',
      )
    return {
      host,
      ...(methods.length && { methods }),
      ...(path_prefixes.length && { path_prefixes }),
      ...(max_body_bytes && { max_body_bytes }),
    }
  })
  if (rules.length) fields.egress_rules = rules
  return { fields, problems }
}

export function coverage(hosts: string[], rules: RuleDraft[]) {
  return [...new Set(hosts.map(hostKey).filter(Boolean))].map((host) => {
    const matching = rules.flatMap((r, i) => {
      const key = hostKey(r.host)
      return key && (host === key || host.endsWith('.' + key)) ? [i + 1] : []
    })
    return { host, matching }
  })
}

export function controlSummary(m: AgentManifest) {
  const parts: string[] = []
  if (m.egress_mode === 'ask') parts.push('Operator review for unlisted hosts')
  if (m.egress_mode === 'sentinel') parts.push('Sentinel review for unlisted hosts')
  if (m.egress_approval_timeout_seconds)
    parts.push('Approval timeout ' + m.egress_approval_timeout_seconds + 's')
  if (m.egress_rules?.length) parts.push('Host rules ' + m.egress_rules.length)
  if (m.dlp) parts.push('Sensitive data review')
  const s = m.sequence
  if (s?.max_writes) parts.push('Write review after ' + s.max_writes)
  if (s?.max_tool_calls) parts.push('Request limit ' + s.max_tool_calls)
  if (s?.max_repeats) parts.push('Repeat threshold ' + s.max_repeats)
  const g = m.guardrails
  if (g?.injection && g.injection !== 'off') parts.push('Injection ' + g.injection)
  if (g?.pii && g.pii !== 'off') parts.push('Personal data ' + g.pii)
  if (g?.input_pii && g.input_pii !== 'off') parts.push('Model input personal data ' + g.input_pii)
  return parts.join(' · ')
}
