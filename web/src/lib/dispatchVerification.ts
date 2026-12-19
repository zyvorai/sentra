// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { dispatchSize } from './dispatchPreview.ts'

export type Verification = {
  reviewers: string[]
  required: string[]
  quorum: number
  revisions: number
}

export function panel(reviewers: string[], previous?: Verification): Verification {
  // Keep verification enabled even if a roster change removes the last reviewer.
  return { reviewers, required: previous?.required.filter(n => reviewers.includes(n)) ?? [],
    quorum: reviewers.length, revisions: previous?.revisions ?? 0 }
}

export function verificationSize(workers: number, policy: Verification) {
  const base = dispatchSize(workers)
  const count = policy.reviewers.length
  const cycles = policy.revisions
  return {
    max_rounds: base.max_rounds + 1 + 2 * cycles,
    max_sessions: base.max_sessions + count + (count + 1) * cycles,
    max_messages: base.max_messages + 4 * count + 5 * count * cycles,
  }
}

function validSubset(values: string[], allowed: string[]) {
  return new Set(values).size === values.length && values.every(n => allowed.includes(n))
}

export function ruleErrors({ reviewers, quorum, required, revisions }: Verification) {
  const errors: string[] = []
  if (!reviewers.length) errors.push('Select at least one dedicated reviewer.')
  else if (!Number.isInteger(quorum) || quorum <= reviewers.length / 2 || quorum > reviewers.length) {
    errors.push('Require a strict majority up to the full reviewer count.')
  }
  if (!validSubset(required, reviewers)) errors.push('Mandatory approvals must come from distinct reviewers.')
  if (!Number.isInteger(revisions) || revisions < 0 || revisions > 5) errors.push('Choose zero to five corrections.')
  return errors
}

export function verificationErrors(policy: Verification, peers: string[], pins: Record<string, string>) {
  const errors = ruleErrors(policy)
  if (!validSubset(policy.reviewers, peers)) errors.push('Select distinct reviewers from the non-leader participants.')
  for (const name of policy.reviewers) {
    if (pins[name] && Object.keys(pins).some(n => n !== name && pins[n] === pins[name])) {
      errors.push(name + ' needs a deployment digest distinct from all other participants.')
    }
  }
  return errors
}

export type Vote = 'approve' | 'reject' | 'abstain' | 'revise'

export function evaluateVotes(policy: Verification, votes: Map<string, Vote>, revision: number) {
  const { reviewers, quorum, revisions, required } = policy
  if (ruleErrors(policy).length || !Number.isInteger(revision) || revision < 0 || revision > revisions) {
    return 'invalid'
  }
  const ballots = reviewers.map(n => votes.get(n))
  if (ballots.some(v => !v || (v === 'revise' && !revisions))) return 'incomplete'
  if (ballots.includes('reject')) return 'rejected'
  if (ballots.includes('revise')) return revision < revisions ? 'revise' : 'limit'
  if (required.some(name => votes.get(name) !== 'approve')) return 'mandatory'
  return ballots.filter(v => v === 'approve').length < quorum ? 'quorum' : 'approved'
}

export function previewVotes(policy: Verification, votes: Map<string, Vote>, revision: number) {
  const missing = policy.required.filter(name => votes.get(name) !== 'approve')
  return {
    invalid: 'Check the verification settings.',
    incomplete: 'Choose a verdict for each reviewer.',
    rejected: 'Human review · a reviewer rejected the answer.',
    revise: 'Request a correction and collect fresh votes.',
    limit: 'Human review · correction limit reached.',
    mandatory: 'Human review · missing mandatory approval from ' + missing.join(', ') + '.',
    quorum: 'Human review · too few approvals.',
    approved: 'Approved · release the reviewed answer.',
  }[evaluateVotes(policy, votes, revision)]
}
