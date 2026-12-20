// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useState } from 'react'
import type { Draft } from '../lib/swarmBuilder'
import { suggestRoute, type routeCoverage } from '../lib/swarmCoverage'
import type { Scenario } from '../lib/swarmScenarios'

type Report = ReturnType<typeof routeCoverage>

function Summary({ title, value }: { title: string; value: Report['counts']['all'] }) {
  return <div>
    <p className="font-semibold">{title}</p>
    <p>{value.total ? value.covered + ' / ' + value.total + ' · ' + value.percent + '%' : 'No routes'}</p>
    {!!value.total && <progress className="w-full" aria-label={title} value={value.covered} max={value.total}/>}
  </div>
}

export default function SwarmCoverage({ draft, report, load }: {
  draft: Draft
  report: Report
  load: (test: Scenario) => void
}) {
  const [filter, choose] = useState('missing')
  const [open, expand] = useState(false)
  const { counts, routes } = report
  const visible = routes.filter(r => {
    if (filter === 'missing') return !r.direct.size && !r.upstream.size
    if (filter === 'upstream') return !r.direct.size && !!r.upstream.size
    if (filter === 'enabled') return r.enabled
    if (filter === 'disabled') return !r.enabled
    return true
  })
  return <section className="space-y-2">
    <div className="grid gap-3 sm:grid-cols-3">
      <Summary title="All directions" value={counts.all}/>
      <Summary title="Allowed" value={counts.enabled}/>
      <Summary title="Blocked" value={counts.disabled}/>
    </div>
    <p className="sn-table-sub">Only passing tests count. {counts.upstreamOnly} routes are checked solely through
      upstream origins. Coverage describes draft permissions, not live traffic.</p>
    <button className="zf-btn zf-btn-ghost" aria-expanded={open} onClick={() => expand(!open)}>
      {open ? 'Hide coverage details' : 'Explore route coverage'}
    </button>
    {open && <>
      <label className="block">Show routes <select className="sn-select" value={filter}
        onChange={e => choose(e.target.value)}>
        <option value="missing">Untested</option><option value="upstream">Upstream only</option>
        <option value="enabled">Allowed</option><option value="disabled">Blocked</option>
        <option value="all">All directions</option>
      </select></label>
      <p>Numbers refer to test positions below. Loading an example replaces the rehearsal.
        Review it and choose a test ID to save it.</p>
      {visible.length ? <div className="sn-table-wrap overflow-auto max-h-96">
        <table className="sn-table">
          <thead><tr><th>Direction</th><th>Policy</th><th>Direct tests</th><th>Upstream tests</th><th>Example</th></tr></thead>
          <tbody>{visible.map(row => {
            const example = row.direct.size ? null : suggestRoute(draft, row.from, row.to)
            return <tr key={row.from + ':' + row.to}>
              <th scope="row">{row.from} → {row.to}</th><td>{row.enabled ? 'Allowed' : 'Blocked'}</td>
              <td>{[...row.direct].join(', ') || '—'}</td><td>{[...row.upstream].join(', ') || '—'}</td>
              <td>{example ? <button className="zf-btn zf-btn-ghost" onClick={() => load(example)}>
                {row.enabled ? 'Load exchange' : 'Load denial'}
              </button> : row.direct.size ? 'Covered' : 'No short example'}</td>
            </tr>
          })}</tbody>
        </table>
      </div> : <p>No routes match this filter.</p>}
      <a className="zf-btn zf-btn-ghost" download="route-coverage.json"
        href={'data:application/json;charset=utf-8,' + encodeURIComponent(JSON.stringify(counts))}>
        Export coverage counts
      </a>
    </>}
  </section>
}
