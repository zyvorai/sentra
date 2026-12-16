// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import type { LibraryPreview, TemplatePreview } from '../api/agents'

/** Mirrors the server's checks so a mistake is caught before a round trip; the server checks again. */
export function sourceProblem(repo: string, commit: string): string | null {
  const [owner, name, ...extra] = repo.trim().split('/')
  if (!owner || !name || extra.length) return 'The repository is written owner/repo, for example acme/agent-templates.'
  if (owner.length > 39 || !/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(owner)) return 'The owner is a GitHub user or organization name.'
  if (name.length > 100 || !/^[A-Za-z0-9._-]+$/.test(name) || name === '.' || name === '..') return 'The repository name has letters, digits, dots, dashes or underscores only.'
  if (!/^[0-9a-f]{40}$/.test(commit.trim())) return 'Use the full 40-character commit hash in lower case. A branch, tag or short hash is not accepted, so what you review is exactly what is fetched.'
  return null
}

const list = (xs: string[]) => xs.join(', ')

/** What deploying a template would give the agent, one plain sentence each. Nothing is left out because it looks empty. */
export function grantSentences(p: TemplatePreview): string[] {
  const g = p.grants
  return [
    `Runs in the ${g.runtime} runtime.`,
    g.credentials.length ? `Can use these credentials: ${list(g.credentials)}.` : 'Uses no credentials.',
    g.egress_allow_hosts.length ? `Can reach these hosts: ${list(g.egress_allow_hosts)}.` : 'Cannot reach any outside host.',
    g.identity_hosts.length ? `Is signed in to: ${list(g.identity_hosts)}.` : 'Is not signed in to any host.',
    g.allow_private_networks ? 'May reach private networks.' : 'Cannot reach private networks.',
    g.may_call === null ? 'Has no list of agents it may call.' : g.may_call.length ? `May call these agents: ${list(g.may_call)}.` : 'May not call other agents.',
  ]
}

/** True when the preview asks for outside access the person should look at twice. */
export const needsCare = (p: TemplatePreview) =>
  p.grants.credentials.length > 0 || p.grants.egress_allow_hosts.length > 0 || p.grants.identity_hosts.length > 0 || !!p.grants.allow_private_networks

export interface LibrarySummary {
  fresh: number
  unchanged: number
  conflicts: number
  executables: number
  /** An import with any conflict is refused whole. */
  blocked: boolean
  text: string
}

export function summariseLibrary(p: LibraryPreview): LibrarySummary {
  const count = (s: string) => p.skills.filter(k => k.status === s).length
  const fresh = count('new')
  const unchanged = count('unchanged')
  const conflicts = count('conflict')
  const executables = p.skills.reduce((n, k) => n + k.executable.length, 0)
  const text = `${fresh} new, ${unchanged} unchanged, ${conflicts} in conflict` + (executables ? `, ${executables} executable ${executables === 1 ? 'file' : 'files'}` : '')
  return { fresh, unchanged, conflicts, executables, blocked: conflicts > 0, text }
}
