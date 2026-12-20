// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import type { AgentRecord } from '../api/agents'
import logs from '../catalog/log-summary.mjs?raw'
import latency from '../catalog/latency.mjs?raw'
import shape from '../catalog/json-shape.mjs?raw'
import lines from '../catalog/unique-lines.mjs?raw'
import checklist from '../catalog/checklist.mjs?raw'
import commits from '../catalog/commits.mjs?raw'

import migration from '../catalog/migration-waves.mjs?raw'
import gpu from '../catalog/gpu-queue.mjs?raw'
import disruption from '../catalog/disruption.mjs?raw'
import restore from '../catalog/restore-window.mjs?raw'
import access from '../catalog/access-review.mjs?raw'
import flows from '../catalog/flow-drift.mjs?raw'
import meter from '../catalog/tenant-meter.mjs?raw'
import headroom from '../catalog/vm-headroom.mjs?raw'

export interface Starter {
  id: string
  title: string
  category: string
  summary: string
  sample: string
  source: string
}

export const catalog: Starter[] = [
  { id: 'log-summary', title: 'Log summary', category: 'Operations', source: logs,
    summary: 'Count severity levels without copying log messages into the result.',
    sample: 'INFO started\nWARN slow response\nERROR unavailable' },
  { id: 'latency', title: 'Latency percentiles', category: 'Operations', source: latency,
    summary: 'Calculate nearest-rank p50, p95 and p99 from milliseconds.',
    sample: '24, 38, 45, 42, 102, 256' },
  { id: 'json-shape', title: 'JSON field profile', category: 'Data', source: shape,
    summary: 'Find missing fields and mixed types across JSON records.',
    sample: '[{"id":1,"tag":"ok"},{"id":"2"}]' },
  { id: 'unique-lines', title: 'Unique lines', category: 'Data', source: lines,
    summary: 'Trim lines and remove blanks and duplicates in first-seen order.',
    sample: 'Pune\nKolkata\nPune' },
  { id: 'checklist', title: 'Checklist tracker', category: 'Engineering', source: checklist,
    summary: 'Extract open items and count completed Markdown checkboxes.',
    sample: '- [x] Build\n- [ ] Review' },
  { id: 'commits', title: 'Release digest', category: 'Engineering', source: commits,
    summary: 'Group conventional commit subjects and flag breaking change markers.',
    sample: 'feat: add search\nfix(ui): focus input\nfeat(api)!: change schema' },
  { id:'migration-waves', title:'Migration window planner', category:'Infrastructure', source:migration,
    summary:'Pack guest sizes into transfer windows by shared throughput and parallelism. Flag oversized guests.',
    sample:'{"sizesGiB":[80,40,20,125],"throughputGiBPerHour":50,"windowHours":2,"parallel":2}' },
  { id:'gpu-queue', title:'GPU queue placement', category:'Infrastructure', source:gpu,
    summary:'Fit whole-GPU jobs on single hosts in queue order and distinguish fragmentation from exhaustion.',
    sample:'{"free":[4,2],"requests":[1,4,2]}' },
  { id:'disruption', title:'Kubernetes disruption budget review', category:'Infrastructure', source:disruption,
    summary:'Check reported PodDisruptionBudget headroom and flag missing or stale generations.',
    sample:'{"items":[{"metadata":{"generation":2},"status":{"observedGeneration":2,"disruptionsAllowed":0}}]}' },
  { id:'restore-window', title:'Recovery point selector', category:'Infrastructure', source:restore,
    summary:'Compare tested backups against RPO, RTO and rollback time in minutes.',
    sample:'{"rpo":30,"rto":20,"window":40,"points":[{"age":5,"restore":10,"verify":5,"rollback":15,"tested":true}]}' },
  { id:'access-review', title:'Access recertification', category:'Governance', source:access,
    summary:'Find active grants missing ownership, review or a valid expiry. Use matching epoch units.',
    sample:'{"asOf":1000,"grants":[{"expires":900,"owner":true,"reviewed":false,"active":true}]}' },
  { id:'flow-drift', title:'Network denial trends', category:'Governance', source:flows,
    summary:'Compare denied flow percentages across two samples and flag increases above a minimum sample size.',
    sample:'{"previous":{"allowed":99,"denied":1},"current":{"allowed":91,"denied":9},"minEvents":50,"increasePoints":5}' },
  { id:'tenant-meter', title:'Subscription usage estimate', category:'Business', source:meter,
    summary:'Estimate per-tenant base and excess charges using integer minor units for one billing period.',
    sample:'{"baseMinor":5000,"included":100,"extraMinor":5,"usage":[95,150]}' },
  { id:'vm-headroom', title:'VM fleet headroom', category:'Infrastructure', source:headroom,
    summary:'Estimate new guest slots after CPU and memory reserves and loss of the largest spare host.',
    sample:'{"hosts":[{"cpu":32,"memoryMiB":65536,"usedCpu":10,"usedMiB":16000}],"reservePercent":20,"guest":{"cpu":2,"memoryMiB":4096}}' },
]

export function matches(query: string, ...fields: string[]) {
  const text = fields.join(' ').toLowerCase()
  return query.trim().toLowerCase().split(/\s+/).every(word => text.includes(word))
}

export interface Settings {
  name: string
  template: string
  ttl: number
  limit: number
  /** Who answers for this agent; empty for nobody yet. */
  owner: string
  /** Circuit breaker: refuse brokered requests past this many in a session. 0 for no limit. */
  maxToolCalls: number
  /** Loop breaker: pause the session after this many identical requests got the same answer. 0 for off. */
  maxRepeats: number
  /** What to do when a response tells the agent to ignore its instructions. */
  injection: 'off' | 'flag' | 'block'
  /** What to do when a response carries email addresses, social security or card numbers, or a recognisable API key or private key. */
  pii: 'off' | 'flag' | 'redact'
}

export function settingsFor(item: Starter): Settings {
  return { name: 'market-' + item.id, template: 'node22-agent', ttl: 300, limit: 2, owner: '', maxToolCalls: 0, maxRepeats: 0, injection: 'off', pii: 'off' }
}

export function problem(settings: Settings, agents: AgentRecord[]) {
  const { name, template, ttl, limit } = settings
  if (!/^[a-z][a-z0-9_-]{0,62}$/.test(name)) return 'Use a lowercase name starting with a letter, up to 63 characters.'
  if (agents.some(a => a.name === name)) return 'This name is already deployed. Choose a new name or open Deployments.'
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(template)) return 'Enter a registered Node template name.'
  if (!Number.isInteger(ttl) || ttl < 30 || ttl > 3600) return 'Choose a lifetime of 30–3600 seconds.'
  if (!Number.isInteger(limit) || limit < 1 || limit > 16) return 'Choose a session limit of 1–16.'
  const { owner, maxToolCalls } = settings
  if (owner.trim().length > 120 || Array.from(owner).some(c => c.charCodeAt(0) < 32)) return 'The owner is at most 120 characters of plain text.'
  if (!Number.isInteger(maxToolCalls) || maxToolCalls < 0 || maxToolCalls > 100000) return 'Choose a request limit of 0 (none) to 100000.'
  const { maxRepeats } = settings
  if (!Number.isInteger(maxRepeats) || maxRepeats < 0 || maxRepeats === 1 || maxRepeats > 1000) return 'Choose a repeat limit of 0 (off) or 2 to 1000.'
  return ''
}

export function deployment(item: Starter, settings: Settings, agents: AgentRecord[]) {
  const error = problem(settings, agents)
  if (error) throw new Error(error)
  const bytes = new TextEncoder().encode(item.source)
  return {
    name: settings.name,
    bundle_base64: btoa(Array.from(bytes, b => String.fromCharCode(b)).join('')),
    manifest: {
      runtime: 'node' as const, template: settings.template, runtime_port: 8080,
      ttl_seconds: settings.ttl, max_concurrent_sessions: settings.limit,
      credentials: [], egress_allow_hosts: [], allow_private_networks: false,
      egress_mode: 'deny' as const, warm_pool_size: 0,
      ...(settings.owner.trim() ? { owner: settings.owner.trim() } : {}),
      ...(settings.maxToolCalls > 0 || settings.maxRepeats > 0
        ? { sequence: {
          ...(settings.maxToolCalls > 0 ? { max_tool_calls: settings.maxToolCalls } : {}),
          ...(settings.maxRepeats > 0 ? { max_repeats: settings.maxRepeats } : {}),
        } } : {}),
      ...(settings.injection !== 'off' || settings.pii !== 'off'
        ? { guardrails: { injection: settings.injection, pii: settings.pii } } : {}),
    },
  }
}
