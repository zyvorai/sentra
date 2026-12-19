// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useEffect, useRef, useState } from 'react'
import { guestResult } from '../api/swarmMonitor'
import { completeRounds, inspectDispatch, verificationCounts, type BallotHistory } from '../lib/dispatchBallots'
import type { Conversation } from '../lib/swarmMonitor'

const labels = {
  approved: 'Approval threshold met', rejected: 'Rejected', revise: 'Correction requested',
  limit: 'Correction limit reached', mandatory: 'Mandatory approval missing', quorum: 'Too few approvals',
}

export function VoteHistory({ history }: { history: BallotHistory }) {
  const [reveal, set] = useState(false)
  return <div className="space-y-3">
    {history.map(row => <section key={row.number} className="space-y-1">
      <h4 className="font-semibold">Round {row.number} · {labels[row.outcome]}</h4>
      <p>{row.approvals} approve · {row.rejections} reject · {row.corrections} request correction ·
        {' '}{row.abstentions} abstain</p>
      {!!row.missing.length && <p>Required approval missing from {row.missing.join(', ')}</p>}
      {reveal && row.ballots.map(b => <p className="break-all" key={b.reviewer}>
        {b.reviewer} · {b.verdict} · {b.reason}
      </p>)}
    </section>)}
    <button className="zf-btn zf-btn-ghost" aria-expanded={reveal} onClick={() => set(!reveal)}>
      {reveal ? 'Hide reviewer details' : 'Reveal reviewers and reasons'}
    </button>
    <a className="zf-btn zf-btn-ghost" download="verification-counts.json"
      href={'data:application/json;charset=utf-8,' + encodeURIComponent(JSON.stringify(verificationCounts(history)))}>
      Export vote counts
    </a>
  </div>
}

function Reader({ swarm }: { swarm: Conversation }) {
  const [history, show] = useState<BallotHistory>()
  const [busy, lock] = useState(false)
  const [failed, warn] = useState(false)
  const current = useRef<AbortController | null>(null)
  useEffect(() => () => { current.current?.abort(); current.current = null }, [])
  async function inspect() {
    if (current.current) return
    const controller = new AbortController()
    current.current = controller
    const timer = setTimeout(() => controller.abort(), 30000)
    lock(true)
    warn(false)
    try {
      const rows = await inspectDispatch(swarm, id => guestResult(id, controller.signal))
      if (current.current === controller && !controller.signal.aborted) show(rows)
    } catch {
      if (current.current === controller) warn(true)
    } finally {
      clearTimeout(timer)
      if (current.current === controller) {
        if (controller.signal.aborted) warn(true)
        current.current = null
        lock(false)
      }
      controller.abort()
    }
  }
  return <div className="space-y-2">
    <button className="zf-btn zf-btn-ghost" disabled={busy}
      onClick={() => history ? show(undefined) : inspect()}>
      {busy ? 'Checking evidence…' : history ? 'Hide verification history' : 'Inspect completed votes'}
    </button>
    {failed && <p role="alert">Could not reconcile the evidence and votes. Check the router trace.</p>}
    {history && <VoteHistory history={history}/>}
  </div>
}

export default function DispatchBallots({ swarm }: { swarm: Conversation }) {
  const policy = swarm.dispatch?.verification
  if (!policy) return null
  const count = completeRounds(swarm)
  // Remount the reader on changed evidence or membership, even for reused run IDs.
  const key = JSON.stringify([swarm.key, policy, swarm.turns.map(t => [t.id, t.agent, t.version, t.round, t.state, t.updated, t.messages])])
  return <section className="space-y-2">
    <h3 className="font-semibold">Reviewer votes · {policy.quorum} approvals required</h3>
    <p>{count} complete voting rounds · {policy.revisions} corrections allowed</p>
    {count > 0 ? <Reader key={key} swarm={swarm}/> : <p>No complete voting round yet.</p>}
    <p className="sn-table-sub">Visible ballots describe individual rounds. Confirm the final decision with the router.</p>
  </section>
}
