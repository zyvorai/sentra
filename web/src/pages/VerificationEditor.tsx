// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useState } from 'react'
import { panel, previewVotes, type Verification, type Vote } from '../lib/dispatchVerification'

function toggle(names: string[], name: string) {
  return names.includes(name) ? names.filter(n => n !== name) : [...names, name]
}

function VotePreview({ policy }: { policy: Verification }) {
  const [votes, setVotes] = useState(new Map<string, Vote>())
  const [revision, setRevision] = useState(0)
  return <details className="space-y-2">
    <summary className="cursor-pointer">Try sample votes</summary>
    <p>Local preview only. Each corrected answer needs fresh votes. No ballots are exported.</p>
    {policy.revisions > 0 && <label className="block">Answer version <select className="sn-select"
      value={revision} onChange={e => { setRevision(Number(e.target.value)); setVotes(new Map()) }}>
      <option value={0}>Initial answer</option>
      {Array.from({ length: policy.revisions }, (_, i) =>
        <option key={i} value={i + 1}>Correction {i + 1}</option>)}
    </select></label>}
    {policy.reviewers.map(name => <label key={name} className="block break-all">{name} <select
      className="sn-select" value={votes.get(name) ?? ''} onChange={e => {
        const next = new Map(votes)
        if (!e.target.value) next.delete(name)
        else next.set(name, e.target.value as Vote)
        setVotes(next)
      }}>
      <option value="">Choose verdict</option>
      <option value="approve">Approve</option>
      <option value="reject">Reject</option>
      <option value="abstain">Abstain</option>
      {policy.revisions > 0 && <option value="revise">Request correction</option>}
    </select></label>)}
    <p role="status">{previewVotes(policy, votes, revision)}</p>
    <button className="zf-btn zf-btn-ghost" onClick={() => setVotes(new Map())}>Clear votes</button>
  </details>
}

export default function VerificationEditor({ peers, policy, change }: {
  peers: string[]
  policy?: Verification
  change: (value?: Verification) => void
}) {
  return <section className="space-y-2">
    <label><input type="checkbox" checked={!!policy}
      onChange={e => change(e.target.checked ? panel([]) : undefined)}/> Verify answers before release</label>
    {policy && <>
      <p>Reviewers see the full task, assignment, worker result and proposed answer.
        They cannot bid. Keep at least two workers.</p>
      <p className="sn-table-sub">Changing the roster resets approval to unanimity. Any rejection blocks release.</p>
      <div className="space-y-2">
        {peers.map(name => <div key={name} className="flex flex-wrap gap-2">
          <label className="break-all"><input type="checkbox" checked={policy.reviewers.includes(name)}
            onChange={() => change(panel(toggle(policy.reviewers, name), policy))}/> Reviewer · {name}</label>
          {policy.reviewers.includes(name) && <label><input type="checkbox" checked={policy.required.includes(name)}
            aria-label={'Require approval from ' + name}
            onChange={() => change({ ...policy, required: toggle(policy.required, name) })}/> Mandatory</label>}
        </div>)}
      </div>
      <div className="grid gap-2 sm:grid-cols-2">
        <label>Approvals required <input type="number" className="sn-input block w-full"
          disabled={!policy.reviewers.length} min={Math.floor(policy.reviewers.length / 2) + 1}
          max={policy.reviewers.length} value={policy.quorum || ''}
          onChange={e => change({ ...policy, quorum: e.target.valueAsNumber })}/></label>
        <label>Correction limit <input type="number" className="sn-input block w-full" min={0} max={5}
          value={Number.isFinite(policy.revisions) ? policy.revisions : ''}
          onChange={e => change({ ...policy, revisions: e.target.valueAsNumber })}/></label>
      </div>
      {!!policy.reviewers.length && Number.isInteger(policy.revisions) && policy.revisions >= 0 &&
        policy.revisions <= 5 && <VotePreview key={JSON.stringify([policy.reviewers, policy.revisions])} policy={policy}/>}
    </>}
  </section>
}
