// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useEffect, useMemo, useState } from 'react'
import { listAgents } from '../api/agents'
import { createSchedule, type Schedule } from '../api/agentGateway'
import { collisions, defaults, limits, plan, type Fields } from '../lib/schedulePlan'
import '../styles/schedulePlanner.css'

const presets = [
  ['Every 15 minutes', '*/15 * * * *'], ['Hourly', '0 * * * *'], ['Daily', '0 9 * * *'],
  ['Weekdays', '0 9 * * 1-5'], ['Mondays', '0 9 * * 1'], ['Monthly', '0 9 1 * *'],
]
const keys = Object.keys(limits) as (keyof Fields)[]

export function ScheduleStats({ schedule: s }: { schedule: Schedule }) {
  return <details className="sp-stats">
    <summary>{s.cron} UTC · {s.runs ?? 'Unknown'} runs</summary>
    <p>Recorded cost {s.accumulated_cost == null ? 'unavailable' : '$' + s.accumulated_cost.toFixed(4)}</p>
    {keys.map(k => s.bounds?.[k] != null && <p key={k}>{limits[k]} · {s.bounds[k]}</p>)}
    {!keys.some(k => s.bounds?.[k] != null) && <p>No stop conditions reported</p>}
    {s.consecutive_no_progress != null && <p>Without progress · {s.consecutive_no_progress}</p>}
    {s.stopped_reason && <p>Stopped · {s.stopped_reason}</p>}
  </details>
}

export default function SchedulePlanner({ schedules, saved, close }: { schedules: Schedule[]; close: () => void; saved: () => void }) {
  const [agents, setAgents] = useState<string[]>([])
  const [agent, choose] = useState('')
  const [cron, setCron] = useState('0 9 * * 1-5')
  const [fields, update] = useState(defaults)
  const [input, edit] = useState('')
  const [now, tick] = useState(Date.now)
  const [busy, submitting] = useState(false)
  const [error, warn] = useState('')
  const result = useMemo(() => plan(cron, fields, input, now), [cron, fields, input, now])
  const overlap = collisions(agent, result.next ?? [], schedules)
  useEffect(() => {
    let active = true
    listAgents().then(r => {
      if (active) setAgents(r.items.map(a => a.name))
    }).catch(() => { if (active) warn('Could not load agents. Close and reopen the planner to retry.') })
    const timer = setInterval(() => tick(Date.now()), 15000)
    return () => { active = false; clearInterval(timer) }
  }, [])

  async function activate() {
    if (!agent || busy || !result.next) return
    const current = plan(cron, fields, input, Date.now())
    if (!current.next || current.next[0] !== result.next[0]) {
      tick(Date.now())
      return warn('The preview changed. Review the new start time.')
    }
    const summary = keys.filter(k => current.bounds[k] != null).map(k => limits[k] + ' · ' + current.bounds[k])
    if (!window.confirm(['Activate recurring sessions for ' + agent + '?', cron.trim() + ' UTC',
      'First expected start ' + new Date(current.next[0]).toISOString(), ...summary,
      'Sessions can spend model budget.'].join('\n'))) return
    submitting(true)
    try {
      await createSchedule({ agent, cron: cron.trim(), input: current.input, bounds: current.bounds })
      saved()
    } catch {
      warn('Activation unconfirmed. Check the trigger list before retrying. Verify the agent, input and schedule.')
      submitting(false)
    }
  }

  return <fieldset disabled={busy} className="glass-panel sp-plan">
    <h2 className="sn-section">Plan an agent schedule</h2>
    <label>Agent<select className="sn-input" value={agent} onChange={e => choose(e.target.value)}>
      <option value="">Choose an agent</option>
      {agents.map(a => <option key={a}>{a}</option>)}
    </select></label>
    <p>This planner omits user IDs. Agents requiring a per-user home need a user-scoped schedule.</p>
    <div className="sp-presets">{presets.map(([label, value]) =>
      <button key={label} className="zf-btn zf-btn-sm" aria-pressed={cron === value} onClick={() => setCron(value)}>{label}</button>)}</div>
    <label>UTC cron<input className="sn-input" value={cron} onChange={e => setCron(e.target.value)} /></label>
    <p>Minute, hour, day of month, month, weekday. Both day fields must match. Sunday is 0 or 7.</p>
    <div className="sp-fields">{keys.map(k => <label key={k}>{limits[k]}
      <input className="sn-input" inputMode={k === 'max_cost' ? 'decimal' : 'numeric'} placeholder="Unset"
        value={fields[k]} onChange={e => update({ ...fields, [k]: e.target.value })} />
    </label>)}</div>
    <p>Choose at least one positive limit. Lifetime starts at creation. The runtime checks cost after runs finish, so a run can exceed the threshold.</p>
    <label>Session input (optional JSON)
      <textarea rows={3} className="sn-code" value={input} onChange={e => edit(e.target.value)} />
    </label>
    <p>Schedule input is stored on the server. Keep credentials and private data out of it.</p>
    {result.next ? <section aria-live="polite">
      <strong>{result.week} cron matches in the next seven days</strong>
      <p>Upcoming matches before limits, active sessions or admission checks. Local zone · {Intl.DateTimeFormat().resolvedOptions().timeZone}</p>
      <ol>{result.next.map(t => <li key={t}><time dateTime={new Date(t).toISOString()}>{new Date(t).toISOString().slice(0,16).replace('T',' ')} UTC</time>
        <span>{new Date(t).toLocaleString()}</span></li>)}</ol>
      {!!overlap.length && <p role="alert">{overlap.length} existing schedules for this agent have a next start in this preview. Check for duplicate work.</p>}
    </section> : <p role="alert">{result.error}</p>}
    {error && <p role="alert">{error}</p>}
    <button className="zf-btn zf-btn-primary" disabled={!agent || !result.next} onClick={activate}>Review and activate</button>
    <button className="zf-btn" onClick={close}>Cancel</button>
  </fieldset>
}
