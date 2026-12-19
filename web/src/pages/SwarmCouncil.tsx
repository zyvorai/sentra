// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useEffect, useRef, useState } from 'react'
import { guestResult } from '../api/swarmMonitor'
import type { Conversation } from '../lib/swarmMonitor'
import { ballotRounds, inspectVotes, type BallotRound } from '../lib/swarmCouncil'

function Ballot({ batch }: { batch: BallotRound }) {
  const [result, show] = useState<Awaited<ReturnType<typeof inspectVotes>>>()
  const [busy, lock] = useState(false)
  const [error, warn] = useState(false)
  const request = useRef<AbortController | null>(null)
  useEffect(() => () => { request.current?.abort(); request.current = null }, [])
  async function read() {
    if (request.current) return
    const controller = new AbortController()
    request.current = controller
    const timer = setTimeout(() => controller.abort(), 20000)
    lock(true)
    warn(false)
    try {
      const tally = await inspectVotes(batch, id => guestResult(id, controller.signal))
      if (request.current === controller) show(tally)
    } catch {
      if (request.current === controller) warn(true)
    } finally {
      controller.abort()
      clearTimeout(timer)
      if (controller === request.current) {
        request.current = null
        lock(false)
      }
    }
  }
  return <div className="space-y-2">
    <button className="zf-btn zf-btn-ghost" disabled={busy} onClick={() => result ? show(undefined) : read()}>
      {busy ? 'Reading…' : result ? 'Hide votes' : 'Inspect votes'} · round {batch.round}
    </button>
    {error && <p role="alert">Could not match the complete ballot and proposal. Check the router trace.</p>}
    {result && <>
      <strong className="block">{result.meetsThreshold ? 'Threshold met' : 'Threshold missed'} · {result.support} supporting</strong>
      {!!result.missing.length && <p>Required support missing from {result.missing.join(', ')}</p>}
      <details><summary>Reveal proposal and reviewer reasons</summary>
        <pre className="whitespace-pre-wrap break-all">{batch.proposal}</pre>
        {result.ballots.map(b => <p key={b.reviewer} className="break-words">{b.reviewer} · {b.vote} · {b.reason}</p>)}
      </details>
    </>}
  </div>
}

export default function SwarmCouncil({ swarm }: { swarm: Conversation }) {
  const policy = swarm.turns[0].council
  if (!policy) return null
  const rounds = ballotRounds(swarm)
  return <section className="space-y-2">
    <h3 className="font-semibold">Council · {policy.quorum} of {policy.reviewers.length} votes required</h3>
    <p>Required reviewers · {policy.required.join(', ') || 'None'} · Revision limit {policy.revisions}</p>
    {rounds.map(batch => <Ballot key={JSON.stringify([batch.leaderId, ...batch.turns.map(t => t.id)])} batch={batch}/>)}
    {!rounds.length && <p>No complete, consistent ballot round is visible yet.</p>}
    <p>These counts describe visible votes. Check the router decision before acting. Votes do not authorize changes.</p>
  </section>
}
