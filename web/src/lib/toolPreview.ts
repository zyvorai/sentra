// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import type { ToolServer, ToolRule, ToolPin, DryRunReport } from '../api/agentGateway'

export interface Policy {
  rules: ToolRule[]
  dryRun: boolean
  pinTools: boolean
}

function matches(pattern: string, name: string) {
  return pattern.endsWith('*') ? name.startsWith(pattern.slice(0, -1)) : pattern === name
}

export const decisions = {
  pass: 'No rule refusal',
  justified: 'Reason accepted',
  deny: 'Refuse',
  reason: 'Reason required',
  logDeny: 'Record refusal only',
  logReason: 'Record missing reason only',
  approval: 'Held for a person',
  logApproval: 'Record approval rule only',
  conditional: 'Depends on arguments or session',
  held: 'Definition held',
  unknown: 'Definition status unavailable',
}
type Decision = keyof typeof decisions

// Mirrors mcp_gateway::judge. The broker evaluates the rules before applying
// definition holds. Only the per-tool rules participate in dry run.
export function evaluate(name: string, policy: Policy, blocked: boolean | null, reasonLength: number) {
  const hits = policy.rules.flatMap((r, i) => (matches(r.tool, name) ? [i + 1] : []))
  // A rule with conditions cannot be judged from a tool name alone.
  const sure = hits.map((n) => policy.rules[n - 1]).filter((r) => !r.when?.length)
  const maybe = sure.length < hits.length
  const denied = sure.some((r) => r.action === 'deny')
  const justified = reasonLength >= 10 && reasonLength <= 300
  const wantsReason = sure.some((r) => r.action === 'require_justification')
  let rule: Decision = 'pass'
  if (denied) rule = policy.dryRun ? 'logDeny' : 'deny'
  else if (maybe) rule = 'conditional'
  else if (wantsReason && !justified) rule = policy.dryRun ? 'logReason' : 'reason'
  else if (sure.some((r) => r.action === 'require_approval')) rule = policy.dryRun ? 'logApproval' : 'approval'
  else if (wantsReason) rule = 'justified'
  let decision: Decision = rule
  if (policy.pinTools && rule !== 'deny' && rule !== 'reason') {
    if (blocked === null) decision = 'unknown'
    else if (blocked) decision = 'held'
  }
  return { hits, rule, decision, denied }
}

export function preview(
  server: ToolServer,
  draft: Policy,
  pins: ToolPin[] | null,
  reasonLength: number,
) {
  const saved = { rules: server.rules ?? [], dryRun: !!server.dry_run, pinTools: !!server.pin_tools }
  const proposed = { ...draft, rules: draft.rules.map((r) => ({ ...r, tool: r.tool.trim() })) }
  const held = new Set(pins?.filter((p) => p.blocked).map((p) => p.tool))
  return [...new Set(server.tools)].map((name) => {
    const blocked = pins === null ? null : held.has(name)
    const before = evaluate(name, saved, blocked, reasonLength)
    const after = evaluate(name, proposed, blocked, reasonLength)
    const changed = before.decision !== after.decision || before.rule !== after.rule
    return { name, before, after, changed }
  })
}
export type Row = ReturnType<typeof preview>[number]

export function diagnostics(rows: Row[], rules: ToolRule[]) {
  return rules.map((rule, index) => {
    const matching = rows.filter((row) => row.after.hits.includes(index + 1))
    const overridden = rule.action === 'deny' ? 0 : matching.filter((r) => r.after.denied).length
    return { number: index + 1, matches: matching.length, overridden }
  })
}

export function selectTools(rows: Row[], query: string, filter: string) {
  const term = query.trim().toLowerCase()
  return rows.filter(
    (r) =>
      r.name.toLowerCase().includes(term) &&
      (!filter ||
        (filter === 'changed' && r.changed) ||
        (filter === 'overlap' && r.after.hits.length > 1) ||
        (filter === 'unmatched' && !r.after.hits.length) ||
        (filter === 'refusal' && ['held', 'deny', 'reason', 'approval'].includes(r.after.decision))),
  )
}

export function impactReport(rows: Row[], rules: ToolRule[]) {
  const totals = (side: 'before' | 'after') => {
    const counts: Partial<Record<Decision, number>> = {}
    for (const row of rows) {
      const key = row[side].decision
      counts[key] = (counts[key] ?? 0) + 1
    }
    return counts
  }
  return {
    tools: rows.length,
    changed: rows.filter((r) => r.changed).length,
    saved: totals('before'),
    draft: totals('after'),
    overlaps: rows.filter((r) => r.after.hits.length > 1).length,
    unmatchedRules: diagnostics(rows, rules).filter((d) => !d.matches).length,
  }
}

export function historyRows(report: DryRunReport, query: string, action: string) {
  const term = query.trim().toLowerCase()
  return report.items.filter(
    (item) =>
      (!action || item.would === action) &&
      (!term || [item.tool, item.session_id].some((s) => s?.toLowerCase().includes(term))),
  )
}
