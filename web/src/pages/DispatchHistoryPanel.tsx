// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useState } from 'react'
import type { DispatchHistory } from '../lib/dispatchHistory'

export default function DispatchHistoryPanel({ history }: { history: DispatchHistory }) {
  const [show, reveal] = useState(false)
  const { workers, reviewers, policy, selection, stage, corrections } = history
  return <section className="space-y-2 border-t border-[var(--zf-hairline)] pt-3">
    <h3 className="font-semibold">Specialist dispatch · {stage}</h3>
    <p>{workers} workers · {policy.min_offers} eligible offers required ·
      {' '}{policy.prefer === 'cost' ? 'Lowest cost' : 'Shortest time'} preferred</p>
    {selection ? <>
      <p className="break-all">Selected worker · <strong>{selection.winner}</strong> ·
        {' '}{selection.eligible} eligible · Decided by {selection.metric}</p>
      <button className="zf-btn zf-btn-ghost" aria-expanded={show} onClick={() => reveal(!show)}>
        {show ? 'Hide quote details' : 'Compare recorded quotes'}
      </button>
      {show && <>
        <p>Maximum cost {policy.max_cost} · Maximum duration {policy.max_seconds} seconds</p>
        <div className="sn-table-wrap overflow-auto">
          <table className="sn-table">
            <caption>Eligible quotes in rank order, followed by exclusions</caption>
            <thead><tr><th>Worker</th><th>Cost</th><th>Seconds</th><th>Result</th></tr></thead>
            <tbody>{selection.rows.map(row => <tr key={row.name}>
              <th scope="row">{row.name}</th><td>{row.declined ? '—' : row.cost}</td>
              <td>{row.declined ? '—' : row.seconds}</td><td>{row.status}</td>
            </tr>)}</tbody>
          </table>
        </div>
      </>}
    </> : <p>No award is visible. Check the router for a pending decision or human review.</p>}
    {reviewers > 0 && <p>{reviewers} dedicated reviewers · {corrections} correction rounds started.
      Check the router decision for approval before using any proposed answer.</p>}
    <p className="sn-table-sub">Reconstructed from visible session inputs. Quotes are estimates.</p>
  </section>
}
