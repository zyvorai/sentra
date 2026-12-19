// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { evaluateVotes, type Vote } from './dispatchVerification'
import type { Conversation } from './swarmMonitor'

type Read = (id: string) => Promise<unknown>
type Turn = Conversation['turns'][number]
const encoder = new TextEncoder()

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('Cannot reconcile dispatch records')
}

function text(value: unknown, max: number): string {
  check(typeof value === 'string' && value.trim() && encoder.encode(value).length <= max &&
    !/[\uD800-\uDFFF]/u.test(value))
  return value
}

function fields(value: unknown, keys: string[]): Record<string, unknown> {
  check(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k)))
  return value as Record<string, unknown>
}

function ballot(reviewer: string, value: unknown, revisions: number) {
  const { verdict, reason } = fields(value, ['verdict', 'reason'])
  check(verdict === 'approve' || verdict === 'reject' || verdict === 'abstain' ||
    (verdict === 'revise' && revisions > 0))
  return { reviewer, verdict: verdict as Vote, reason: text(reason, 1024) }
}

export function completeRounds(swarm: Conversation) {
  if (!swarm.dispatch?.verification || swarm.warnings.length) return 0
  let rounds = 0
  for (const [number, batch] of swarm.rounds) {
    if (!batch.every(t => t.state === 'completed')) break
    if (number >= 6 && number % 2 === 0) rounds++
  }
  return rounds
}

async function readVotes(batch: Turn[], read: Read, revisions: number) {
  const votes = []
  // Limit simultaneous event streams even when all reviewers finish together.
  for (let i = 0; i < batch.length; i += 4) {
    const group = batch.slice(i, i + 4)
    votes.push(...await Promise.all(group.map(async t => ballot(t.agent, await read(t.id), revisions))))
  }
  return votes
}

/** A complete prefix is useful during an active correction. Never infer later approval. */
export async function inspectDispatch(swarm: Conversation, read: Read) {
  const policy = swarm.dispatch?.verification
  const count = completeRounds(swarm)
  check(policy && count)
  const rounds = new Map(swarm.rounds)
  const one = (number: number) => {
    const batch = rounds.get(number)
    check(batch?.length === 1)
    return batch[0]
  }
  const task = one(1).messages[0].text
  const assignment = text(fields(await read(one(3).id), ['assignment']).assignment, 4096)
  const result = text(fields(await read(one(4).id), ['result']).result, 4096)
  check(one(4).messages[0].text === assignment && one(5).messages[0].text === result)
  const history = []
  const seen = new Set<string>()
  for (let revision = 0; revision < count; revision++) {
    const number = 6 + 2 * revision
    const batch = rounds.get(number)
    check(batch?.length === policy.reviewers.length)
    const candidate = text(fields(await read(one(number - 1).id), ['final']).final, 4096)
    check(!seen.has(candidate))
    seen.add(candidate)
    const evidence = [task, assignment, result, candidate]
    check(batch.every(t => evidence.every((item, i) => t.messages[i]?.text === item)))
    const ballots = await readVotes(batch, read, policy.revisions)
    const votes = new Map(ballots.map(b => [b.reviewer, b.verdict]))
    const outcome = evaluateVotes(policy, votes, revision)
    check(outcome !== 'invalid' && outcome !== 'incomplete')
    const feedback = rounds.get(number + 1)
    if (feedback) {
      check(outcome === 'revise')
      const requests = ballots.filter(b => b.verdict === 'revise')
      const messages = feedback[0].messages
      check(messages.length === requests.length && requests.every(b =>
        messages.some(m => m.from === b.reviewer && m.text === b.reason)))
    }
    const missing = policy.required.filter(name => votes.get(name) !== 'approve')
    const tally = (v: Vote) => ballots.filter(b => b.verdict === v).length
    history.push({ number, outcome, ballots, missing, approvals: tally('approve'),
      rejections: tally('reject'), corrections: tally('revise'), abstentions: tally('abstain') } as const)
  }
  return history
}

export type BallotHistory = Awaited<ReturnType<typeof inspectDispatch>>

export function verificationCounts(history: BallotHistory) {
  return history.map(({ number, outcome, missing, approvals, rejections, corrections, abstentions }) =>
    ({ round: number, outcome, missingRequired: missing.length, approvals, rejections, corrections, abstentions }))
}
