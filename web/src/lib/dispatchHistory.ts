// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { policyErrors, simulate, type DispatchPolicy, type Quote } from './dispatchPreview.ts'

type Turn = {
  dispatch: unknown
  agent: string
  leader: string
  round: number
  version?: string
  peers: string[]
  messages: { from: string | null; text: string }[]
}
const object = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v)
const same = (a: string[], b: string[]) =>
  JSON.stringify([...a].sort()) === JSON.stringify([...b].sort())
const subset = (v: unknown, names: string[]): v is string[] =>
  Array.isArray(v) && v.length <= names.length && v.every(n => names.includes(n)) && new Set(v).size === v.length

function parseTeam(raw: unknown, leader: string) {
  if (!object(raw) || !object(raw.deployments) || !object(raw.policy)) return
  const pins = raw.deployments
  const names = Object.keys(pins).sort()
  if (!names.includes(leader) || names.length > 16 || names.some(n =>
    !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(n) || n.includes('..') ||
    typeof pins[n] !== 'string' || !/^[a-f0-9]{64}$/.test(pins[n]))) return
  const p = raw.policy
  const v = p.verification
  const peers = names.filter(n => n !== leader)
  let reviewers: string[] = []
  let revisions = 0
  let verification
  if (v !== undefined) {
    if (!object(v) || !subset(v.reviewers, peers) || !v.reviewers.length ||
        !subset(v.required, v.reviewers) || typeof v.quorum !== 'number' || !Number.isInteger(v.quorum) ||
        v.quorum <= v.reviewers.length / 2 || v.quorum > v.reviewers.length) return
    reviewers = [...v.reviewers].sort()
    if (reviewers.some(r => names.some(n => r !== n && pins[r] === pins[n]))) return
    if (v.revisions !== undefined) {
      if (typeof v.revisions !== 'number' || !Number.isInteger(v.revisions) || v.revisions < 1 || v.revisions > 5) return
      revisions = v.revisions
    }
    verification = { reviewers, revisions, required: [...v.required].sort(), quorum: v.quorum }
  }
  const workers = peers.filter(n => !reviewers.includes(n))
  const policy = { prefer: p.prefer, max_cost: p.max_cost, max_seconds: p.max_seconds,
    min_offers: p.min_offers } as DispatchPolicy
  if (policyErrors(policy, workers.length).length) return
  const signature = JSON.stringify([names.map(n => [n, pins[n]]), policy, verification])
  return { workers, reviewers, revisions, policy, pins, names, signature, verification }
}

function rank(turn: Turn, workers: string[], policy: DispatchPolicy) {
  const quotes = new Map<string, Quote>()
  const reported = new Map<string, unknown>()
  for (const message of turn.messages) {
    const name = message.from
    if (!name || !workers.includes(name) || quotes.has(name)) return
    let row: unknown
    try { row = JSON.parse(message.text) } catch { return }
    if (!object(row) || row.agent !== name) return
    const declined = row.status === 'declined'
    if (!same(Object.keys(row), declined ? ['agent', 'status'] : ['agent', 'status', 'cost', 'seconds'])) return
    if (!declined && (typeof row.cost !== 'number' || typeof row.seconds !== 'number')) return
    quotes.set(name, { declined, cost: Number(row.cost), seconds: Number(row.seconds) })
    reported.set(name, row.status)
  }
  const result = simulate(policy, workers, quotes)
  if (result.errors.length || !result.winner) return
  const labels = new Map([['Selected', 'eligible'], ['Eligible', 'eligible'], ['Declined', 'declined'],
    ['Over budget', 'over_budget'], ['Too slow', 'too_slow']])
  if (workers.some(n => reported.get(n) !== labels.get(result.status.get(n)!))) return
  const first = quotes.get(result.winner)!
  const next = quotes.get(result.eligible[1])
  const other = policy.prefer === 'cost' ? 'seconds' : 'cost'
  const metric = !next ? 'sole eligible offer' : first[policy.prefer] !== next[policy.prefer] ?
    policy.prefer : first[other] !== next[other] ? other : 'worker name'
  const order = [...result.eligible, ...workers.filter(n => !result.eligible.includes(n))]
  return { winner: result.winner, metric, eligible: result.eligible.length,
    rows: order.map(name => ({ name, ...quotes.get(name)!, status: result.status.get(name)! })) }
}

export function phase(round: number) {
  return ['brief', 'quote', 'award', 'work', 'review'][round - 1] ?? (round % 2 ? 'revise' : 'verify')
}

/** Reconstruct visible inputs only. There is no vote outcome in a session input. */
export function dispatchHistory(turns: Turn[]) {
  const first = turns[0]
  if (!first || first.round !== 1 || turns.length > 128) return
  const team = parseTeam(first.dispatch, first.leader)
  if (!team) return
  const { workers, reviewers, revisions, names, policy } = team
  const latest = turns[turns.length - 1].round
  if (latest > (reviewers.length ? 6 + 2 * revisions : 5)) return
  const award = turns.find(t => t.round === 3)
  const selection = award && rank(award, workers, policy)
  if (latest >= 3 && !selection) return
  for (let round = 1; round <= latest; round++) {
    const batch = turns.filter(t => t.round === round)
    const stage = phase(round)
    const expected = stage === 'quote' ? workers : stage === 'work' ? [selection!.winner] :
      stage === 'verify' ? reviewers : [first.leader]
    if (!same(expected, batch.map(t => t.agent))) return
    for (const t of batch) {
      const d = t.dispatch
      if (!object(d) || d.phase !== stage || t.leader !== first.leader ||
          parseTeam(d, t.leader)?.signature !== team.signature ||
          d.selected !== (round < 3 ? null : selection!.winner) ||
          d.revision !== (revisions ? Math.max(0, Math.floor((round - 5) / 2)) : undefined) ||
          t.version !== (team.pins[t.agent] as string).slice(0, 12) ||
          !same(t.peers, names.filter(n => n !== t.agent))) return
      const senders = t.messages.map(m => m.from)
      if (stage === 'revise' && (!senders.length || !subset(senders, reviewers))) return
      if (stage === 'review' && (senders.length !== 1 || senders[0] !== selection!.winner)) return
      if ((stage === 'quote' || stage === 'work' || stage === 'verify') &&
          (senders.length !== (stage === 'verify' ? 4 : 1) || senders.some(n => n !== first.leader))) return
    }
  }
  return { selection, policy, verification: team.verification, workers: workers.length, reviewers: reviewers.length,
    corrections: Math.max(0, Math.floor((latest - 5) / 2)), stage: phase(latest) }
}
export type DispatchHistory = NonNullable<ReturnType<typeof dispatchHistory>>
