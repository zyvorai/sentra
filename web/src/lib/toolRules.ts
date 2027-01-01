// Copyright 2027 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import type { ToolCondition, ToolRule, ToolRuleAction, ToolServer } from '../api/agentGateway'

export const MAX_RULES = 64

export const ACTION_LABEL: Record<ToolRuleAction, string> = {
  deny: 'Refuse',
  require_justification: 'Require a reason',
  require_approval: 'Ask a person',
}

/** A rule's conditions in words. */
export function conditionText(c: ToolCondition): string {
  if (c.tainted !== undefined) return c.tainted ? 'the session is tainted' : 'the session is not tainted'
  if (c.called !== undefined) return `the session has called ${c.called}${c.server ? ` on ${c.server}` : ''} at least ${c.at_least ?? 1} time(s)`
  const value = c.value === undefined ? '' : ` ${JSON.stringify(c.value)}`
  return `${c.arg} ${(c.op ?? '').replace(/_/g, ' ')}${value}`
}

/** Why the rules cannot be saved, or null. Mirrors the runtime's checks. */
export function rulesProblem(rules: ToolRule[]): string | null {
  if (rules.length > MAX_RULES) return `At most ${MAX_RULES} rules.`
  if (rules.some(r => !r.tool.trim())) return 'Every rule needs a tool name or a prefix ending in *.'
  const seen = new Set<string>()
  for (const r of rules) {
    const key = `${r.tool.trim()}|${r.action}|${JSON.stringify(r.when ?? [])}`
    if (seen.has(key)) return `“${r.tool.trim()}” appears twice with the same action.`
    seen.add(key)
  }
  return null
}

export const REACHES = ['sealed', 'scoped', 'wide'] as const

/** Who may use a server and how often, as edited: the limit is the text of its input. */
export interface Access {
  reach: NonNullable<ToolServer['allowed_reach']>
  perAgent: string
}

export function accessOf(server: ToolServer): Access {
  return { reach: server.allowed_reach ?? [], perAgent: server.max_calls_per_minute_per_agent?.toString() ?? '' }
}

export function accessProblem({ perAgent }: Access): string | null {
  const text = perAgent.trim()
  if (!text) return null
  const n = Number(text)
  return Number.isInteger(n) && n >= 1 && n <= 6000 ? null : 'The limit per agent is a whole number from 1 to 6000.'
}

export function limitSummary(server: ToolServer): string {
  const parts = [
    server.max_calls_per_minute ? `${server.max_calls_per_minute}/min per session` : '',
    server.max_calls_per_minute_per_agent ? `${server.max_calls_per_minute_per_agent}/min per agent` : '',
  ].filter(Boolean)
  return parts.join(', ') || 'no limit'
}

/** The registration to send: the server as it is, with the edited rules (blank rules dropped) and dry-run flag. */
export function serverBody(server: ToolServer, rules: ToolRule[], dryRun: boolean, pinTools = !!server.pin_tools, access: Access = accessOf(server)): Omit<ToolServer, 'name'> {
  const { name: _name, rules: _rules, dry_run: _dry, pin_tools: _pin, allowed_reach: _reach, max_calls_per_minute_per_agent: _limit, ...rest } = server
  void _name; void _rules; void _dry; void _pin; void _reach; void _limit
  const clean = rules.map(r => ({ tool: r.tool.trim(), action: r.action, ...(r.when?.length ? { when: r.when } : {}) }))
  const perAgent = access.perAgent.trim()
  return {
    ...rest,
    ...(clean.length ? { rules: clean } : {}),
    ...(dryRun ? { dry_run: true } : {}),
    ...(pinTools ? { pin_tools: true } : {}),
    ...(access.reach.length ? { allowed_reach: access.reach } : {}),
    ...(perAgent ? { max_calls_per_minute_per_agent: Number(perAgent) } : {}),
  }
}

/** What a pin status means to the person reading it. */
export const PIN_LABEL: Record<string, string> = {
  approved: 'Approved',
  changed: 'Changed since approval',
  flagged: 'Looks planted',
}
export const FINDING_LABEL: Record<string, string> = {
  'hidden-characters': 'hidden characters',
  'important-tag': 'an <important> tag',
  'secret-file-lure': 'mentions keys or secret files',
  'side-instruction': 'extra instructions for the model',
}
export function findingText(f: string) { return FINDING_LABEL[f] ?? f.replace(/-/g, ' ') }

/** One line for the table: what the policy does today. */
export function policySummary(server: ToolServer): string {
  const n = server.rules?.length ?? 0
  if (n === 0) return 'No per-tool rules'
  const base = `${n} rule${n === 1 ? '' : 's'}`
  return server.dry_run ? `${base}, trying out (not enforced)` : `${base}, enforced`
}

/** Tools named by a rule that the server does not list: they can never be called, so the rule does nothing. */
export function unreachableRules(server: ToolServer, rules: ToolRule[]): string[] {
  return rules
    .map(r => r.tool.trim())
    .filter(t => t && !t.endsWith('*') && !server.tools.includes(t))
}
