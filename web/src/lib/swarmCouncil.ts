// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import type { Conversation } from './swarmMonitor'

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const integer = (v: unknown, min: number, max: number): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max

export function councilPolicy(data: unknown, leader: string, agent: string, version: string, round: number) {
  if (!object(data) || !object(data.policy) || !object(data.deployments) ||
    data.phase !== (round % 2 ? 'propose' : 'vote') || data.revision !== Math.floor((round - 1) / 2) ||
    (round % 2 === 1) !== (agent === leader)) return null
  const roster = Object.entries(data.deployments).sort(([a], [b]) => a.localeCompare(b))
  const reviewers = roster.map(([name]) => name).filter(n => n !== leader)
  const { quorum, must_support, revisions } = data.policy
  const pin = data.deployments[agent]
  if (roster.length < 3 || roster.length > 16 || !Object.hasOwn(data.deployments, leader) ||
    !Object.hasOwn(data.deployments, agent) || typeof pin !== 'string' || version !== pin.slice(0, 12) ||
    roster.some(([name, digest]) => !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(name) || name.includes('..') ||
      typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) ||
    !integer(quorum, Math.floor(reviewers.length / 2) + 1, reviewers.length) ||
    !integer(revisions, 0, 5) || round > 2 * (revisions + 1) || !Array.isArray(must_support) ||
    must_support.some(n => !reviewers.includes(n)) || new Set(must_support).size !== must_support.length) return null
  return { quorum, required: [...must_support].sort() as string[], revisions, reviewers, roster }
}

export function ballotRounds(swarm: Conversation) {
  const policy = swarm.turns[0].council
  if (!policy || swarm.warnings.length) return []
  const batches = new Map(swarm.rounds)
  return swarm.rounds.flatMap(([round, turns]) => {
    const proposal = batches.get(round - 1)
    if (round % 2 || proposal?.length !== 1 || proposal[0].state !== 'completed' ||
      turns.length !== policy.reviewers.length || !policy.reviewers.every(name => turns.some(t => t.agent === name)) ||
      turns.some(t => t.state !== 'completed' || t.messages.length !== 1 ||
        t.messages[0].from !== swarm.leader || t.messages[0].text !== turns[0].messages[0].text)) return []
    return [{ round, policy, turns, leaderId: proposal[0].id, proposal: turns[0].messages[0].text }]
  })
}

export type BallotRound = ReturnType<typeof ballotRounds>[number]

export async function inspectVotes(batch: BallotRound, read: (id: string) => Promise<unknown>) {
  const leader = await read(batch.leaderId)
  if (!object(leader) || Object.keys(leader).length !== 1 || leader.proposal !== batch.proposal) {
    throw new Error('Proposal mismatch')
  }
  const ballots: { reviewer: string; vote: string; reason: string }[] = []
  for (let offset = 0; offset < batch.turns.length; offset += 3) {
    const chunk = batch.turns.slice(offset, offset + 3)
    const results = await Promise.all(chunk.map(t => read(t.id)))
    for (const [index, result] of results.entries()) {
      if (!object(result) || Object.keys(result).length !== 2 || typeof result.vote !== 'string' ||
        !['support', 'challenge', 'abstain'].includes(result.vote) || typeof result.reason !== 'string' ||
        !result.reason.trim() || new TextEncoder().encode(result.reason).length > 2048 ||
        new TextEncoder().encode(JSON.stringify(result)).length > 4096) throw new Error('Invalid vote')
      ballots.push({ reviewer: chunk[index].agent, vote: result.vote, reason: result.reason })
    }
  }
  const supporting = ballots.filter(b => b.vote === 'support').map(b => b.reviewer)
  const missing = batch.policy.required.filter(n => !supporting.includes(n))
  return { ballots, support: supporting.length, missing,
    meetsThreshold: !missing.length && supporting.length >= batch.policy.quorum }
}
