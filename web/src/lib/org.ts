// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import type { OrgAgent, OrgView } from '../api/agents'

export interface TreeNode { agent: OrgAgent; reports: TreeNode[] }

export const allAgents = (org: OrgView): OrgAgent[] => [...org.departments.flatMap(d => d.agents), ...org.unassigned]

/**
 * The reporting lines as a forest: an agent with no boss, or a boss that is not deployed, is a root.
 * A loop has no root, so its members are added as roots too and each is shown once, never recursing forever.
 */
export function reportingForest(agents: OrgAgent[]): TreeNode[] {
  const byName = new Map(agents.map(a => [a.name, a]))
  const kids = new Map<string, OrgAgent[]>()
  const roots: OrgAgent[] = []
  for (const a of agents) {
    if (a.reports_to && byName.has(a.reports_to) && a.reports_to !== a.name) kids.set(a.reports_to, [...(kids.get(a.reports_to) ?? []), a])
    else roots.push(a)
  }
  const seen = new Set<string>()
  const build = (a: OrgAgent): TreeNode => {
    seen.add(a.name)
    return { agent: a, reports: (kids.get(a.name) ?? []).filter(k => !seen.has(k.name)).sort(byNameOrder).map(build) }
  }
  const forest = roots.sort(byNameOrder).map(build)
  // Anything not reached sits in a loop: show it as a root instead of hiding it.
  for (const a of [...agents].sort(byNameOrder)) if (!seen.has(a.name)) forest.push(build(a))
  return forest
}
const byNameOrder = (a: OrgAgent, b: OrgAgent) => a.name.localeCompare(b.name)

/** Problems grouped by agent name. */
export function problemsByAgent(org: OrgView): Map<string, string[]> {
  const m = new Map<string, string[]>()
  for (const p of org.problems) m.set(p.agent, [...(m.get(p.agent) ?? []), p.problem])
  return m
}

/** Who each agent may call, only for agents that list any, with a mark for callees that are not deployed. */
export function callRows(org: OrgView): { from: string; to: { name: string; deployed: boolean }[] }[] {
  const deployed = new Set(allAgents(org).map(a => a.name))
  const by = new Map<string, string[]>()
  for (const e of org.edges) by.set(e.from, [...(by.get(e.from) ?? []), e.to])
  return [...by.entries()].sort(([a], [b]) => a.localeCompare(b))
    .map(([from, to]) => ({ from, to: to.sort().map(name => ({ name, deployed: deployed.has(name) })) }))
}
