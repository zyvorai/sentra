// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useEffect, useRef, useState } from 'react'
import { guestResult } from '../api/swarmMonitor'
import type { Conversation } from '../lib/swarmMonitor'
import { comparable, compareRuns, compareVotes, comparisonCounts, hasVotes,
  type Comparison } from '../lib/swarmComparison'

type Pair = { base: Conversation; current: Conversation }
type Counts = Awaited<ReturnType<typeof compareVotes>>

function Table({ rows, title }: { rows: Comparison['metrics']; title: string }) {
  return <div className="sn-table-wrap overflow-auto">
    <table className="sn-table">
      <thead><tr><th>{title}</th><th>Baseline</th><th>Selected</th><th>Change</th></tr></thead>
      <tbody>{rows.map(r => <tr key={r.label}>
        <th scope="row">{r.label}</th><td>{r.before}</td><td>{r.after}</td>
        <td>{r.delta > 0 ? '+' : ''}{r.delta}</td>
      </tr>)}</tbody>
    </table>
  </div>
}

export function VoteCounts({ counts }: { counts: Counts }) {
  return <div className="grid gap-3 md:grid-cols-2">
    {([['Baseline', counts.before], ['Selected', counts.after]] as const).map(([title, rows]) =>
      <section key={title} className="space-y-2">
        <h4 className="font-semibold">{title}</h4>
        {rows.map(r => <p key={r.round}>Round {r.round} · {r.outcome} · {r.approvals} in favor ·
          {' '}{r.abstentions} abstained · {r.missingRequired} mandatory approvals missing ·
          {' '}{'challenges' in r ? r.challenges + ' challenges' :
            r.rejections + ' rejected · ' + r.corrections + ' requested correction'}</p>)}
      </section>)}
  </div>
}

function Votes({ base, current }: Pair) {
  const [counts, show] = useState<Counts>()
  const [busy, lock] = useState(false)
  const [failed, warn] = useState(false)
  const active = useRef<AbortController | null>(null)
  useEffect(() => () => { active.current?.abort(); active.current = null }, [])
  async function load() {
    if (active.current) return
    const controller = new AbortController()
    active.current = controller
    const timer = setTimeout(() => controller.abort(), 45000)
    lock(true)
    warn(false)
    try {
      const rows = await compareVotes(base, current, id => guestResult(id, controller.signal))
      controller.signal.throwIfAborted()
      if (active.current === controller) show(rows)
    } catch {
      if (active.current === controller) warn(true)
    } finally {
      clearTimeout(timer)
      controller.abort()
      if (active.current === controller) {
        active.current = null
        lock(false)
      }
    }
  }
  return <div className="space-y-2">
    <button className="zf-btn zf-btn-ghost" disabled={busy} onClick={() => counts ? show(undefined) : load()}>
      {busy ? 'Reading results…' : counts ? 'Hide vote comparison' : 'Compare completed votes'}
    </button>
    {failed && <p role="alert">Could not check both vote histories. Review each run separately.</p>}
    {counts && <VoteCounts counts={counts}/>}
    <p className="sn-table-sub">Reads guest results for both runs. Confirm final decisions with the router.</p>
  </div>
}

export function Difference({ base, current }: Pair) {
  const report = compareRuns(base, current)
  const { flags, changed, added, removed, routes } = report
  return <div className="space-y-3">
    <p>Baseline · {base.runId} · {base.status}<br/>Selected · {current.runId} · {current.status}</p>
    <p className="sn-table-sub">Changes reflect visible sessions. Ongoing runs and different tasks can affect counts.</p>
    {flags.leaderChanged && <p>Leader changed from {base.leader} to {current.leader}.</p>}
    {flags.dispatchPolicyChanged && <p>Quote limits or selection preferences changed.</p>}
    {flags.reviewPolicyChanged && <p>Review rules or reviewer membership changed.</p>}
    {current.dispatch && <p>Selected worker · {base.dispatch?.selection?.winner ?? 'No visible award'}
      {' → '}{current.dispatch.selection?.winner ?? 'No visible award'}</p>}
    <Table rows={report.metrics} title="Workload"/>
    {!!changed.length && <p>Different versions · {changed.join(', ')}</p>}
    {!!added.length && <p>Seen only in selected run · {added.join(', ')}</p>}
    {!!removed.length && <p>Seen only in baseline · {removed.join(', ')}</p>}
    {!!routes.length && <details>
      <summary className="cursor-pointer">Changed delivery counts by route ({routes.length})</summary>
      <Table rows={routes} title="Sender → recipient"/>
    </details>}
    {hasVotes(base) && hasVotes(current) && <Votes base={base} current={current}
      key={JSON.stringify([base, current].map(run => [run.key, run.turns.map(t => [t.id, t.agent, t.version, t.updated, t.state, t.round, t.council, t.dispatch, t.messages])]))}/>}
    <a download="swarm-comparison.json" className="zf-btn zf-btn-ghost"
      href={'data:application/json;charset=utf-8,' + encodeURIComponent(JSON.stringify(comparisonCounts(report)))}>
      Export comparison counts
    </a>
  </div>
}

export default function SwarmComparison({ current, runs }: { current: Conversation; runs: Conversation[] }) {
  const [key, select] = useState('')
  const choices = runs.filter(r => comparable(r, current))
  const base = choices.find(r => r.key === key)
  if (!choices.length && !key) return null
  return <details className="glass-panel space-y-3 p-4">
    <summary className="cursor-pointer font-semibold">Compare runs</summary>
    <label>Baseline run <select className="sn-select max-w-full" value={key}
      onChange={e => select(e.target.value)}>
      <option value="">Choose another run</option>
      {key && !base && <option value={key}>Baseline no longer available</option>}
      {choices.map(r => <option key={r.key} value={r.key}>{r.runId} · {r.status}</option>)}
    </select></label>
    <p className="sn-table-sub">Only runs with the same owner and mode and no history warnings are listed.</p>
    {base && <Difference base={base} current={current}/>}
  </details>
}
