// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router'
import { getSessionReport, type SessionView } from '../api/agents'
import { actions, failureRate, handoff, incidents, inspectFailures, sampleSize,
  type Group, type Snapshot } from '../lib/runIncidents'
import { familyLink } from '../lib/runFamilies'

const time = (at: number) => new Date(at).toLocaleString()

function Evidence({ group }: { group: Group }) {
  const [reports, show] = useState<Awaited<ReturnType<typeof inspectFailures>>>(null)
  const [loading, lock] = useState(false)
  const controller = useRef<AbortController | null>(null)
  useEffect(() => () => controller.current?.abort(), [])
  async function inspect() {
    if (loading) return
    const request = new AbortController()
    controller.current = request
    lock(true)
    show(null)
    const result = await inspectFailures(group, getSessionReport, request.signal)
    if (result) {
      show(result)
      lock(false)
    }
  }
  return <div className="space-y-2">
    <button className="zf-btn zf-btn-ghost zf-btn-sm" disabled={loading} onClick={inspect}>
      {loading ? 'Reading reports…' : 'Inspect latest ' + Math.min(sampleSize, group.rows.length) + ' host reports'}
    </button>
    {reports && <div role="status">
      <p>{reports.sampled - reports.unavailable} reports verified · {reports.unavailable} unavailable or mismatched</p>
      {reports.sampled > reports.unavailable && <p>{reports.failedChecks} failed checks · {reports.noChecks} reports without checks ·
        {' '}{reports.openItems} remaining items · {reports.rollbackEntries} rollback entries</p>}
      <p className="sn-table-sub">Open each run to verify what the host checked and whether rollback is possible.</p>
    </div>}
  </div>
}

function GroupReview({ group }: { group: Group }) {
  const [limit, expand] = useState(20)
  const ids = new Set(group.rows.map(row => row.id))
  return <section className="glass-panel p-4 space-y-3">
    <h2 className="text-lg font-semibold">{group.category} · {group.rows.length} runs across {group.affected} agent(s)</h2>
    <p>{actions[group.category]} Classification is a clue. Confirm it against the run timeline.</p>
    <Evidence group={group}/>
    <details>
      <summary className="cursor-pointer">Affected versions ({group.versions.length})</summary>
      {group.versions.map(v => <p key={JSON.stringify([v.agent, v.version])}>
        {v.agent} · {v.version || 'unknown version'} · {v.count} failures
      </p>)}
    </details>
    <div className="sn-table-wrap">
      <table className="sn-table">
        <thead><tr><th>Run</th><th>Version</th><th>Updated</th><th>Lineage</th></tr></thead>
        <tbody>{group.rows.slice(0, limit).map(row => <tr key={row.id}>
          <td><Link className="sn-table-link" to={'/app/runs/' + encodeURIComponent(row.id)}>{row.agent} · {row.status}</Link></td>
          <td>{row.version || 'Unknown'}</td><td>{time(row.at)}</td>
          <td><Link className="auth-link" to={familyLink(row.id)}>
            {row.parent && ids.has(row.parent) ? 'Parent in this group' : 'Run family'}
          </Link></td>
        </tr>)}</tbody>
      </table>
    </div>
    {limit < group.rows.length && <button className="zf-btn zf-btn-ghost" onClick={() => expand(limit + 20)}>Show 20 more</button>}
  </section>
}

function Outcomes({ label, totals }: { label: string; totals: Snapshot['current'] }) {
  const rate = failureRate(totals)
  return <div className="glass-panel p-4">
    <h3>{label}</h3>
    <strong className="text-xl">{rate === null ? 'No outcomes' : (100 * rate).toFixed(1) + '% failed or expired'}</strong>
    <p>{totals.completed} completed · {totals.failed} failed · {totals.expired} expired</p>
  </div>
}

type Props = { sessions: SessionView[]; now: number; agents: string[] }

export default function RunIncidents({ sessions, now, agents }: Props) {
  const [minutes, windowSize] = useState(60)
  const [agent, filter] = useState('')
  const [snapshot, capture] = useState(() => incidents(sessions, now, minutes))
  const [selected, choose] = useState('')
  const { groups, burst, end, start } = snapshot
  const group = groups.find(g => g.category === selected) ?? groups[0]
  function refresh(span: number, name: string) {
    windowSize(span)
    filter(name)
    capture(incidents(sessions, now, span, name))
    choose('')
  }
  return <div className="space-y-4">
    <div className="sn-filters">
      <label>Period <select className="sn-select" value={minutes} onChange={e => refresh(Number(e.target.value), agent)}>
        <option value={15}>15 minutes</option><option value={60}>1 hour</option>
        <option value={360}>6 hours</option><option value={1440}>24 hours</option>
      </select></label>
      <label>Agent <select className="sn-select" value={agent} onChange={e => refresh(minutes, e.target.value)}>
        <option value="">All visible agents</option>
        {agent && !agents.includes(agent) && <option value={agent}>{agent} (no longer visible)</option>}
        {agents.map(name => <option key={name} value={name}>{name}</option>)}
      </select></label>
      <button className="zf-btn zf-btn-primary" onClick={() => refresh(minutes, agent)} disabled={end === now}>
        Use latest poll
      </button>
      <a className="zf-btn zf-btn-ghost" download="run-incidents.json"
        href={'data:application/json;charset=utf-8,' + encodeURIComponent(JSON.stringify(handoff(snapshot, !!agent), null, 2))}>
        Export counts
      </a>
    </div>
    <p>Snapshot from {time(start)} to {time(end)}. Uses last update times of visible runs.
      Cancelled and active runs are excluded. Export contains aggregate signals and timestamps only.</p>
    {snapshot.invalid > 0 && <p role="alert">Skipped {snapshot.invalid} duplicate or invalid outcomes, including future timestamps.</p>}
    <div className="grid gap-3 md:grid-cols-2">
      <Outcomes label="Selected period" totals={snapshot.current}/>
      <Outcomes label="Previous period of equal length" totals={snapshot.previous}/>
    </div>
    {burst && <div className="glass-panel p-4">
      <h2 className="font-semibold">Widest cluster within five minutes</h2>
      <p>{burst.runs} failures or expirations across {burst.agents} agents · {time(burst.first)} to {time(burst.last)}</p>
      <p>Check shared dependencies and deployment changes. Timing alone cannot establish a common cause.</p>
    </div>}
    {!group ? <p>No failures or expirations in this period.</p> : <>
      <div className="flex flex-wrap gap-2">{groups.map(g => <button key={g.category}
        className={'zf-btn zf-btn-sm ' + (group === g ? 'zf-btn-primary' : 'zf-btn-ghost')}
        aria-pressed={group === g} onClick={() => choose(g.category)}>
        {g.category} · {g.rows.length} now · {g.prior} previous
      </button>)}</div>
      <GroupReview key={JSON.stringify([end, minutes, agent, group.category])} group={group}/>
    </>}
  </div>
}
