// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { blank, buildTeam, limits, type Budget, type Draft } from './swarmBuilder.ts'

export const teamFileLimit = 128 * 1024

function check(ok: unknown, message = 'Invalid team configuration.'): asserts ok {
  if (!ok) throw new Error(message)
}

// JSON.parse keeps only the last occurrence of a key. Inspect the tokens of
// syntactically valid JSON before using it, including escaped spellings of keys.
export function parseTeamJson(text: string): unknown {
  check(new TextEncoder().encode(text).length <= teamFileLimit, 'Team files must fit in 128 KiB.')
  const data: unknown = JSON.parse(text)
  const scopes: Set<string>[] = []
  for (const match of text.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}[\]]|[-\d.eE+]+/g)) {
    const token = match[0]
    if (token === '{' || token === '[') {
      check(scopes.length < 8, 'Team file is nested too deeply.')
      scopes.push(new Set())
    } else if (token === '}' || token === ']') scopes.pop()
    else if (token.endsWith(':')) {
      const key: string = JSON.parse(token.slice(0, -1))
      const scope = scopes[scopes.length - 1]
      check(!scope.has(key), 'Duplicate JSON field.')
      scope.add(key)
    } else if (/^[-\d]/.test(token)) {
      check(/^-?\d+$/.test(token), 'Use integer JSON values for team limits.')
    }
  }
  return data
}

function fields(value: unknown, allowed?: string[]) {
  check(value && typeof value === 'object' && !Array.isArray(value))
  if (allowed) check(Object.keys(value).every(key => allowed.includes(key)), 'Unexpected team field.')
  return value as Record<string, unknown>
}

function names(value: unknown): string[] {
  check(Array.isArray(value) && value.length <= 16 && value.every(n => typeof n === 'string') &&
    new Set(value).size === value.length, 'Expected a list of distinct participants.')
  return value
}

function integer(value: unknown, fallback?: number) {
  const n = value === undefined ? fallback : value
  check(typeof n === 'number' && Number.isSafeInteger(n), 'Expected a whole number.')
  return n
}

export function importTeam(text: string): Draft {
  const data = fields(parseTeamJson(text), ['leader', 'deployments', 'routes', 'council', 'dispatch', ...Object.keys(limits)])
  const deployments = fields(data.deployments)
  const members = Object.keys(deployments).sort()
  check(members.length >= 2 && members.length <= 16 && typeof data.leader === 'string' &&
    members.includes(data.leader), 'Choose a leader from 2–16 deployments.')
  const routes = fields(data.routes, members)
  const inventory = members.map(name => {
    const pin = deployments[name]
    check(typeof pin === 'string' && /^[a-f0-9]{64}$/.test(pin), 'Invalid deployment digest.')
    return { name, version: pin.slice(0, 12), digest_sha256: pin, created_at: '',
      manifest: { template: 'offline', egress_mode: 'deny' as const } }
  })
  const edges = members.flatMap(from => names(routes[from]).map(to => {
    check(members.includes(to) && from !== to, 'Invalid message route.')
    return from + ':' + to
  }))
  const budget = { ...blank.budget }
  for (const field of Object.keys(limits) as (keyof Budget)[]) {
    budget[field] = integer(data[field], budget[field])
  }
  const draft: Draft = { ...blank, members, edges, leader: data.leader, budget, quorum: members.length - 1,
    savedPins: Object.fromEntries(inventory.map(a => [a.name, a.digest_sha256])) }
  if (data.council !== undefined) {
    const c = fields(data.council, ['quorum', 'revisions', 'must_support'])
    draft.council = true
    draft.quorum = integer(c.quorum, members.length - 1)
    draft.revisions = integer(c.revisions, 0)
    draft.required = names(c.must_support === undefined ? [] : c.must_support)
  }
  if (data.dispatch !== undefined) {
    const d = fields(data.dispatch, ['max_cost', 'max_seconds', 'min_offers', 'prefer', 'verification'])
    const prefer = d.prefer === undefined ? 'cost' : d.prefer
    check(prefer === 'cost' || prefer === 'seconds')
    draft.dispatch = { prefer, max_cost: integer(d.max_cost), max_seconds: integer(d.max_seconds),
      min_offers: integer(d.min_offers, 1) }
    if (d.verification !== undefined) {
      const v = fields(d.verification, ['reviewers', 'required', 'revisions', 'quorum'])
      const reviewers = names(v.reviewers)
      draft.verification = { reviewers, required: names(v.required === undefined ? [] : v.required),
        quorum: integer(v.quorum, reviewers.length), revisions: integer(v.revisions, 0) }
    }
  }
  // Validate the saved team against its own pins first. Live permissions and
  // digests must still pass the ordinary inventory recheck before download.
  check(buildTeam(draft, inventory).config, 'Check the saved routes, roles, deployment pins and budgets.')
  return draft
}

export async function readTeamFile(file: Blob) {
  check(file.size <= teamFileLimit, 'Team files must fit in 128 KiB.')
  const bytes = await file.arrayBuffer()
  return importTeam(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
}
