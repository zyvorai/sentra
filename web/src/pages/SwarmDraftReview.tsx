// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useState } from 'react'
import type { Draft } from '../lib/swarmBuilder'
import { draftChanges, draftCounts, type HistoryAction } from '../lib/swarmDraft'

export default function SwarmDraftReview({ baseline, draft, canUndo, canRedo, act }: {
  baseline: Draft
  draft: Draft
  canUndo: boolean
  canRedo: boolean
  act: (action: HistoryAction) => void
}) {
  const [focus, filter] = useState(false)
  const changes = draftChanges(baseline, draft)
  const counts = draftCounts(changes)
  const selected = focus ? changes.filter(row => row.highlight) : changes
  const source = baseline.savedPins ? 'saved team' : baseline.members.length ? 'preset' : 'empty team'
  return <section className="space-y-2">
    <div className="flex flex-wrap items-center gap-2">
      <button className="zf-btn zf-btn-ghost" disabled={!canUndo} onClick={() => act({ type: 'undo' })}>Undo</button>
      <button className="zf-btn zf-btn-ghost" disabled={!canRedo} onClick={() => act({ type: 'redo' })}>Redo</button>
      <button className="zf-btn zf-btn-ghost" disabled={!changes.length}
        onClick={() => act({ type: 'restore' })}>Restore {source}</button>
      <span role="status">{counts.total} changes · {counts.highlighted} highlighted</span>
    </div>
    {!!changes.length && <details className="space-y-2">
      <summary className="cursor-pointer">Review changes from {source}</summary>
      <p>Highlights include new routes, accepted pins, new reviewers, relaxed approval rules and higher limits.
        Live deployment checks still apply.</p>
      <label><input type="checkbox" checked={focus} onChange={e => filter(e.target.checked)}/> Highlights only</label>
      {selected.length ? <div className="sn-table-wrap overflow-auto max-h-96">
        <table className="sn-table">
          <thead><tr><th>Area</th><th>Setting</th><th>Original</th><th>Draft</th></tr></thead>
          <tbody>{selected.map((row, index) => <tr key={index}>
            <td>{row.group}</td>
            <th scope="row" className="break-all">{row.highlight && <strong>Review · </strong>}{row.field}</th>
            <td className="break-all">{row.before}</td>
            <td className="break-all">{row.after}</td>
          </tr>)}</tbody>
        </table>
      </div> : <p>No highlighted changes. Clear the filter to see all edits.</p>}
      <a className="zf-btn zf-btn-ghost" download="team-change-counts.json"
        href={'data:application/json;charset=utf-8,' + encodeURIComponent(JSON.stringify(counts, null, 2))}>
        Export all change counts
      </a>
    </details>}
  </section>
}
