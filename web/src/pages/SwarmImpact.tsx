// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useMemo, useState } from 'react'
import type { Draft } from '../lib/swarmBuilder'
import type { routeCoverage } from '../lib/swarmCoverage'
import { readTeamFile } from '../lib/swarmImport'
import { policyImpact } from '../lib/swarmImpact'
import type { Scenario } from '../lib/swarmScenarios'

type Props = {
  draft: Draft
  tests: Scenario[]
  report: ReturnType<typeof routeCoverage>
  load: (test: Scenario) => void
}

export function ImpactReport({ baseline, draft, tests, report, load }: Props & { baseline: Draft }) {
  const impact = useMemo(() => policyImpact(baseline, draft, tests, report), [baseline, draft, tests, report])
  const { summary, added, removed, budgets, retired, changes, previousFailures } = impact
  const groups = [
    ['New failures', summary.regressions], ['Fixed', summary.fixes],
    ['Still failing', summary.stillFailing], ['Passing in both', summary.passing],
  ] as const
  const a = summary.baselineCoverage
  const b = summary.candidateCoverage
  return <div className="space-y-2 break-words">
    <p>Covered permissions · {a.covered}/{a.total} → {b.covered}/{b.total}</p>
    {summary.leaderChanged && <p>Leader · {baseline.leader} → {draft.leader || 'unset'}</p>}
    {!!added.length && <p>Joined · {added.join(', ')}</p>}
    {!!removed.length && <p>Left · {removed.join(', ')}</p>}
    {budgets.map(item => <p key={item.label}>{item.label} · {item.before} → {item.after}</p>)}
    {groups.map(([label, ids]) => <details key={label} open={label === 'New failures' && !!ids.length}>
      <summary className="cursor-pointer">{label} ({ids.length})</summary>
      {ids.map(id => {
        const test = tests[id - 1]
        return <div key={id} className="my-2">
          <strong>#{id} {test.name}</strong>
          <p>Baseline · {previousFailures[id - 1] ?? 'Passed'}</p>
          <p>Draft · {report.failures[id - 1] ?? 'Passed'}</p>
          <button type="button" className="zf-btn zf-btn-ghost" disabled={test.leader !== draft.leader}
            onClick={() => load(test)}>Rehearse {test.name}</button>
        </div>
      })}
    </details>)}
    <p>{summary.enabled} enabled · {summary.disabled} disabled · {summary.uncovered} changes without a passing draft test</p>
    {changes.map(c => <p key={c.from + ':' + c.to}>
      {c.enabled ? 'Enabled' : 'Disabled'} {c.from} → {c.to}
      {!!c.direct.length && ' · direct tests ' + c.direct.join(', ')}
      {!!c.upstream.length && ' · upstream tests ' + c.upstream.join(', ')}
      {!c.covered && ' · untested'}
    </p>)}
    {!!retired.length && <details><summary>Routes retired with members ({retired.length})</summary>
      {retired.map(edge => <p key={edge}>{edge.replace(':', ' → ')}</p>)}
    </details>}
    <a className="zf-btn zf-btn-ghost" download="route-impact.json"
      href={'data:application/json;charset=utf-8,' + encodeURIComponent(JSON.stringify(summary, null, 2))}>Download anonymous counts and test positions</a>
  </div>
}

export default function SwarmImpact(props: Props) {
  const [baseline, setBaseline] = useState<Draft>()
  const [busy, lock] = useState(false)
  const [error, warn] = useState(false)
  async function compare(file: File) {
    lock(true)
    warn(false)
    setBaseline(undefined)
    try {
      const team = await readTeamFile(file)
      if (team.council || team.dispatch) throw new Error()
      setBaseline(team)
    } catch {
      warn(true)
    } finally {
      lock(false)
    }
  }
  return <details className="space-y-2">
    <summary className="cursor-pointer font-semibold">Compare routing policies</summary>
    <p>Choose a saved conversation team as the baseline. Both versions use the current suite.
      This comparison ignores deployment pins and does not change your draft.</p>
    <label>Baseline team <input type="file" accept=".json" disabled={busy} className="max-w-full"
      onChange={e => {
        const file = e.target.files?.[0]
        e.target.value = ''
        if (file) void compare(file)
      }}/></label>
    {busy && <p role="status">Reading baseline…</p>}
    {error && <p role="alert">Choose a valid conversation team file up to 128 KiB.</p>}
    {baseline && <>
      <button type="button" className="zf-btn zf-btn-ghost" onClick={() => setBaseline(undefined)}>Clear baseline</button>
      <ImpactReport {...props} baseline={baseline}/>
    </>}
  </details>
}
