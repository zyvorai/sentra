// Copyright 2027 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import type { Project, ProjectMember, ProjectSpec } from '../api/agentGateway'

export const MAX_BUDGET = 10_000_000
export const MAX_AGENTS = 64

export type BudgetTone = 'ok' | 'warn' | 'bad' | 'none'

export interface BudgetView {
  tone: BudgetTone
  /** A word for the state, so colour is never the only signal. */
  label: string
  /** 0 to 1, or null when there is no budget. */
  fraction: number | null
  text: string
}

/** How a project is doing against its shared budget. Near the limit starts at 80%. */
export function budgetView(p: Pick<Project, 'budget' | 'used_tool_calls' | 'remaining_tool_calls'>): BudgetView {
  const b = p.budget
  if (!b) return { tone: 'none', label: 'No budget', fraction: null, text: 'No shared budget' }
  const used = Math.min(p.used_tool_calls, b.max_tool_calls)
  const fraction = b.max_tool_calls > 0 ? used / b.max_tool_calls : 1
  const left = p.remaining_tool_calls ?? Math.max(0, b.max_tool_calls - p.used_tool_calls)
  const resets = b.resets === 'daily' ? 'resets daily' : 'never resets'
  const text = `${used.toLocaleString()} of ${b.max_tool_calls.toLocaleString()} requests used · ${left.toLocaleString()} left · ${resets}`
  if (left <= 0) return { tone: 'bad', label: 'Reached', fraction: 1, text }
  if (fraction >= 0.8) return { tone: 'warn', label: 'Near the limit', fraction, text }
  return { tone: 'ok', label: 'Within budget', fraction, text }
}

/** Which agents are already in another project, by name, so the form can say where they are. */
export function takenAgents(projects: Project[], editing?: string): Map<string, string> {
  const taken = new Map<string, string>()
  for (const p of projects) {
    if (p.id === editing) continue
    for (const a of p.agents) taken.set(a, p.name)
  }
  return taken
}

export interface ProjectForm {
  name: string
  description: string
  owner: string
  agents: string[]
  steward: string
  hasBudget: boolean
  max: string
  resets: 'never' | 'daily'
  members: ProjectMember[]
  /** Comma or line separated. */
  models: string
  branchStrategy: string
  limitTools: boolean
  tools: string
}

export function emptyForm(owner: string): ProjectForm {
  return { name: '', description: '', owner, agents: [], steward: '', hasBudget: false, max: '1000', resets: 'daily',
    members: [], models: '', branchStrategy: '', limitTools: false, tools: '' }
}

export function formOf(p: Project): ProjectForm {
  return {
    name: p.name, description: p.description, owner: p.owner, agents: [...p.agents], steward: p.steward ?? '',
    hasBudget: !!p.budget, max: String(p.budget?.max_tool_calls ?? 1000), resets: p.budget?.resets ?? 'daily',
    members: (p.members ?? []).map((m) => ({ ...m })), models: (p.preferred_models ?? []).join(', '),
    branchStrategy: p.branch_strategy ?? '', limitTools: p.allowed_tools != null, tools: (p.allowed_tools ?? []).join('\n'),
  }
}

const words = (text: string) => text.split(/[\s,]+/).filter(Boolean)

/** The request body, or the first thing wrong with the form. The server checks again; this only saves a round trip. */
export function specOf(f: ProjectForm): { spec: ProjectSpec } | { error: string } {
  const name = f.name.trim()
  if (!name) return { error: 'Give the project a name.' }
  if (name.length > 80 || !/^[A-Za-z0-9 ._-]+$/.test(name)) {
    return { error: 'A name is up to 80 letters, digits, spaces, dots, dashes or underscores.' }
  }
  if (!f.owner.trim()) return { error: 'Name an owner.' }
  if (f.agents.length > MAX_AGENTS) return { error: `A project has at most ${MAX_AGENTS} agents.` }
  if (f.steward && !f.agents.includes(f.steward)) return { error: 'The steward must be one of the project’s agents.' }
  let budget: ProjectSpec['budget'] = null
  if (f.hasBudget) {
    const n = Number(f.max)
    if (!Number.isInteger(n) || n < 1 || n > MAX_BUDGET) {
      return { error: `The budget is a whole number of requests from 1 to ${MAX_BUDGET.toLocaleString()}.` }
    }
    budget = { max_tool_calls: n, resets: f.resets }
  }
  const ids = f.members.map((m) => m.user_id)
  if (ids.some((id, i) => ids.indexOf(id) !== i)) return { error: 'A member is listed twice.' }
  return {
    spec: {
      name, description: f.description.trim(), owner: f.owner.trim(), agents: f.agents, steward: f.steward || null, budget,
      members: f.members, preferred_models: words(f.models), branch_strategy: f.branchStrategy.trim(),
      allowed_tools: f.limitTools ? words(f.tools) : null,
    },
  }
}
