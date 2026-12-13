// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useMemo, useState } from 'react'
import { Link } from 'react-router'
import type { SessionView } from '../api/agents'
import { formatDuration } from '../lib/runTrace'
import { auditLink } from '../lib/auditInvestigation'
import {
  families, familyFilters, familyReport, selectFamilies, timing, type Family,
} from '../lib/runFamilies'
import '../styles/runFamilies.css'

function download(group: Family, now: number) {
  const text = JSON.stringify(familyReport(group, now), null, 2)
  const a = document.createElement('a')
  a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }))
  a.download = 'run-family.json'
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 2000)
}

interface Selection {
  picked: string[]
  toggle: (id: string) => void
}

function FamilyTimeline({ group, focus, now, picked, toggle, matches }: Selection & {
  group: Family; focus: string; now: number; matches: Set<string>
}) {
  const chart = useMemo(() => timing(group, now), [group, now])
  return <section className="glass-panel rf-timeline">
    <h2 className="sn-section">{group.root.agent} · {group.branches.length} visible sessions</h2>
    {group.issue === 'missing' && <p role="alert">The parent is unavailable. This family starts at the first visible run.</p>}
    {group.issue === 'cycle' && <p role="alert">Circular parent links. One link was omitted for display and reporting.</p>}
    <p>Longest visible path · {group.depth} delegation links. Estimated span · {chart.duration === null ? 'unknown' : formatDuration(chart.duration)}.
      Peak overlap · {chart.peak}.</p>
    <p>Open intervals include hibernation. Finished intervals end at the last update.
      {chart.omitted > 0 && ' Excluded ' + chart.omitted + ' invalid intervals from timing.'}</p>
    <div className="rf-line">
      <button className="zf-btn zf-btn-sm" onClick={() => download(group, now)}>Download family JSON</button>
      <small>Includes visible relationships, statuses and durations. Uses row numbers instead of identifiers.</small>
    </div>
    <ol>
      {chart.rows.map(({ session: s, parent, depth, childCount, openAfterParent, offset, width, ms }) =>
        <li key={s.id} aria-current={focus === s.id ? 'true' : undefined}>
          <div className="rf-branch" style={{ paddingInlineStart: Math.min(depth, 4) * 12 }}>
            <label>
              <input type="checkbox" checked={picked.includes(s.id)} onChange={() => toggle(s.id)}
                aria-label={'Compare ' + s.agent + ' ' + s.id} />
              <strong> {s.agent}</strong> · {s.status}
            </label>
            <small>Level {depth} · {childCount} direct children{!matches.has(s.id) && ' · outside run filters'}</small>
            <div className="rf-line">
              <Link className="auth-link" title={s.id} to={'/app/runs/' + encodeURIComponent(s.id)}>Run {s.id.slice(0,8)}</Link>
              {parent && <Link className="auth-link" title={parent.id} to={'/app/runs/' + encodeURIComponent(parent.id)}>Parent {parent.id.slice(0,8)}</Link>}
              <Link className="auth-link" to={auditLink(s.id)}>Audit</Link>
            </div>
            {openAfterParent && <strong className="rf-alert">Open after parent ended</strong>}
          </div>
          <div>
            <div className="rf-track" aria-hidden="true">
              {ms !== null && ms > 0 && <div data-status={s.status} style={{ marginLeft: offset + '%', width: width + '%' }} />}
            </div>
            <small>{ms === null ? 'Timing unavailable' : formatDuration(ms) + ' · started ' + new Date(s.created_at).toLocaleString()}</small>
          </div>
        </li>)}
    </ol>
  </section>
}

interface Props extends Selection {
  sessions: SessionView[]
  matches: SessionView[]
  focus: string
  select: (id: string) => void
  now: number
}

export default function RunFamilies(props: Props) {
  const { sessions, matches, focus, select } = props
  const [mode, setMode] = useState<keyof typeof familyFilters>('all')
  const [limit, more] = useState(20)
  const groups = useMemo(() => families(sessions), [sessions])
  const ids = useMemo(() => new Set(matches.map(s => s.id)), [matches])
  const shown = useMemo(() => selectFamilies(groups, ids, mode), [groups, ids, mode])
  const active = focus ? shown.find(g => g.branches.some(b => b.session.id === focus)) : undefined
  const totals = shown.reduce((t,g) => ({
    open: t.open + g.unresolved, failed: t.failed + g.failures, lingering: t.lingering + g.openAfterParent,
  }), { open: 0, failed: 0, lingering: 0 })
  return <div className="rf-panel">
    <div className="rf-line">
      <label>Family filter <select className="sn-select" value={mode} onChange={e => {
        setMode(e.target.value as keyof typeof familyFilters)
        more(20)
        select('')
      }}>
        {Object.entries(familyFilters).map(([key,label]) => <option key={key} value={key}>{label}</option>)}
      </select></label>
      {focus && <button className="zf-btn zf-btn-sm" onClick={() => select('')}>Back to families</button>}
    </div>
    <p>Run filters match any member. Counts and timelines include its entire visible family.
      Only explicit parent links connect runs. Other sessions may be outside your access.</p>
    <p aria-live="polite">{shown.length} families · {totals.open} open · {totals.failed} failed or expired · {totals.lingering} open after parent ended</p>
    {active ? <FamilyTimeline picked={props.picked} toggle={props.toggle} now={props.now} focus={focus} group={active} matches={ids} /> : focus ?
      <p>This family is unavailable or excluded by your filters.</p> : <>
        {!shown.length && <p>No families match these filters.</p>}
        {shown.slice(0, limit).map(g => <article className="glass-panel rf-card" key={g.root.id}>
          <div>
            <strong>{g.root.agent}</strong> · {g.root.id.slice(0,8)}
            <p>{g.branches.length} sessions · {g.unresolved} open · {g.failures} failed or expired</p>
            {g.issue && <span className="rf-alert">Incomplete parent links</span>}
            {!!g.openAfterParent && <p className="rf-alert">{g.openAfterParent} open after parent ended</p>}
          </div>
          <button className="zf-btn zf-btn-sm" onClick={() => select(g.root.id)}>Inspect family</button>
        </article>)}
        {shown.length > limit && <button className="zf-btn" onClick={() => more(limit + 20)}>Show more families</button>}
      </>}
  </div>
}
