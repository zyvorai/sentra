// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import type { Conversation } from './swarmMonitor'
import { ballotRounds, inspectVotes } from './swarmCouncil'
import { completeRounds, inspectDispatch, verificationCounts } from './dispatchBallots'

export function mode(run: Conversation) {
  return run.hasDispatch ? 'dispatch' : run.turns[0].council ? 'council' : 'conversation'
}

export function comparable(base: Conversation, current: Conversation) {
  return base.owner === current.owner && base.key !== current.key && mode(base) === mode(current)
    && !base.warnings.length && !current.warnings.length
}

function activity(run: Conversation) {
  const versions = new Map(run.turns.map(t => [t.agent, t.version]))
  const routes = new Map(run.routes.map(r => [r.from + ' → ' + r.to, r.count]))
  return { versions, routes }
}

function rules(run: Conversation) {
  const policy = run.dispatch?.verification ?? run.turns[0].council
  if (!policy) return null
  return { quorum: policy.quorum, required: policy.required, revisions: policy.revisions,
    reviewers: policy.reviewers }
}

function change(label: string, before: number, after: number) {
  return { label, before, after, delta: after - before }
}

export function compareRuns(base: Conversation, current: Conversation) {
  if (!comparable(base, current)) throw new Error('Choose compatible runs')
  const a = activity(base)
  const b = activity(current)
  const members = [...new Set([...a.versions.keys(), ...b.versions.keys()])].sort()
  const added = members.filter(n => !a.versions.has(n))
  const removed = members.filter(n => !b.versions.has(n))
  const changed = members.filter(n => a.versions.has(n) && b.versions.has(n) && a.versions.get(n) !== b.versions.get(n))
  const routes = [...new Set([...a.routes.keys(), ...b.routes.keys()])].sort()
    .map(n => change(n, a.routes.get(n) ?? 0, b.routes.get(n) ?? 0))
    .filter(row => row.delta !== 0).sort((x, y) => Math.abs(y.delta) - Math.abs(x.delta))
  const metrics = [
    change('Rounds', base.latest, current.latest),
    change('Sessions', base.turns.length, current.turns.length),
    change('Participants seen', a.versions.size, b.versions.size),
    change('Messages delivered', base.count, current.count),
    change('Directed routes', a.routes.size, b.routes.size),
    change('Needs attention', base.blockers.length, current.blockers.length),
  ]
  if (base.dispatch && current.dispatch) {
    const left = base.dispatch
    const right = current.dispatch
    metrics.push(change('Workers', left.workers, right.workers),
      change('Reviewers', left.reviewers, right.reviewers),
      change('Corrections started', left.corrections, right.corrections))
    if (left.selection && right.selection) {
      metrics.push(change('Eligible offers', left.selection.eligible, right.selection.eligible))
    }
  }
  const before = base.dispatch?.selection?.winner
  const after = current.dispatch?.selection?.winner
  const flags = {
    leaderChanged: base.leader !== current.leader,
    selectionChanged: before && after ? before !== after : null,
    dispatchPolicyChanged: JSON.stringify(base.dispatch?.policy) !== JSON.stringify(current.dispatch?.policy),
    reviewPolicyChanged: JSON.stringify(rules(base)) !== JSON.stringify(rules(current)),
  }
  return { metrics, flags, routes, added, removed, changed }
}

export type Comparison = ReturnType<typeof compareRuns>

export function comparisonCounts(report: Comparison) {
  return { schema: 'sentra.swarm-comparison.v1', metrics: report.metrics, flags: report.flags,
    added: report.added.length, removed: report.removed.length, versionChanges: report.changed.length,
    routesIncreased: report.routes.filter(r => r.delta > 0).length,
    routesDecreased: report.routes.filter(r => r.delta < 0).length }
}

export function hasVotes(run: Conversation) {
  return completeRounds(run) > 0 || ballotRounds(run).length > 0
}

type Read = (id: string) => Promise<unknown>
async function tally(run: Conversation, read: Read) {
  if (run.dispatch) return verificationCounts(await inspectDispatch(run, read))
  const results = []
  for (const batch of ballotRounds(run)) {
    const votes = await inspectVotes(batch, read)
    results.push({ round: batch.round, approvals: votes.support, missingRequired: votes.missing.length,
      abstentions: votes.ballots.filter(b => b.vote === 'abstain').length,
      challenges: votes.ballots.filter(b => b.vote === 'challenge').length,
      outcome: votes.meetsThreshold ? 'supported' : 'threshold missed' })
  }
  return results
}

export async function compareVotes(base: Conversation, current: Conversation, read: Read) {
  if (!comparable(base, current) || !hasVotes(base) || !hasVotes(current)) {
    throw new Error('Complete vote rounds required')
  }
  // Process one run at a time to preserve the per-reader concurrency limit.
  const before = await tally(base, read)
  const after = await tally(current, read)
  return { before, after }
}
