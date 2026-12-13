// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useMemo, useState } from 'react'
import { compareLimits, defaultEstimate, rehearsalReport, type Estimate, type Simulation } from '../lib/rehearsal'
import { type DeploymentLimits, type Plan } from '../lib/studio'
import { formatDuration } from '../lib/runTrace'
import '../styles/studioRehearsal.css'

const time = (seconds: number) => seconds ? formatDuration(seconds * 1000) : '0 s'

function download(result: Simulation) {
  const json = JSON.stringify(rehearsalReport(result), null, 2)
  const link = document.createElement('a')
  link.href = URL.createObjectURL(new Blob([json], { type: 'application/json' }))
  link.download = 'studio-rehearsal.json'
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 2000)
}

function Timeline({ result }: { result: Simulation }) {
  return <ol className="sr-timeline">
    {result.slots.map(slot => <li key={slot.id}>
      <div className="sr-label">
        <strong>{slot.id}</strong>
        <span>{slot.agent || 'Unassigned'}</span>
      </div>
      {slot.status === 'skipped' ? <span>Skipped after {slot.blockedBy.join(', ')}</span> :
        <div>
          <div className="sr-track" aria-hidden="true">
            <div data-failure={slot.status === 'failed'} style={{
              marginLeft: (slot.start / result.duration * 100) + '%',
              width: ((slot.end - slot.start) / result.duration * 100) + '%',
            }} />
          </div>
          <small>{time(slot.start)} – {time(slot.end)} · {slot.status}
            {slot.wait > 0 && ' · queued ' + time(slot.wait)}</small>
        </div>}
    </li>)}
  </ol>
}

interface Props {
  plan: Plan
  limits: DeploymentLimits
  apply: (parallel: number) => void
  running: boolean
}

export default function StudioRehearsal({ plan, limits, apply, running }: Props) {
  const [estimates, setEstimates] = useState(new Map<string, Estimate>())
  const [failure, fail] = useState('')
  const [expanded, expand] = useState(false)
  const attempt = useMemo(() => {
    if (!expanded) return null
    try { return compareLimits(plan, limits, estimates, failure) }
    catch (error) { return error instanceof Error ? error.message : 'Check estimates.' }
  }, [plan, limits, estimates, failure, expanded])

  function update(id: string, change: Partial<Estimate>) {
    const next = new Map(estimates)
    next.set(id, { ...(next.get(id) ?? defaultEstimate), ...change })
    setEstimates(next)
  }

  return <details className="glass-panel sr-panel" onToggle={e => expand(e.currentTarget.open)}>
    <summary>Rehearse workflow</summary>
    <p>Local simulation only. No sessions start. Each step defaults to 60 seconds and unknown cost.
      A failed step consumes its estimate. Dependent tasks are skipped.</p>
    <p>Deployment limits apply within this plan. Other runs, polling delays, approvals and retries can change actual timings.
      Unassigned steps use only the workflow limit.</p>
    <div className="sr-head">
      <label>Simulate failure
        <select className="sn-input" value={failure} onChange={e => fail(e.target.value)}>
          <option value="">All steps succeed</option>
          {plan.steps.map(s => <option key={s.id}>{s.id}</option>)}
        </select>
      </label>
      <button className="zf-btn zf-btn-sm" onClick={() => { setEstimates(new Map()); fail('') }}>Reset estimates</button>
    </div>
    <details>
      <summary>Step estimates and deployment limits</summary>
      {plan.steps.map(step => {
        const values = estimates.get(step.id) ?? defaultEstimate
        return <div className="sr-inputs" key={step.id}>
          <div className="sr-label"><strong>{step.id}</strong>
            <span>{step.agent || 'Unassigned'} · {limits.has(step.agent) ? 'limit ' + limits.get(step.agent) : 'no reported limit'}</span>
          </div>
          <label>Seconds<input className="sn-input" inputMode="numeric" aria-label={step.id + ' seconds'} value={values.seconds}
            onChange={e => update(step.id, { seconds: e.target.value })} /></label>
          <label>USD<input className="sn-input" inputMode="decimal" aria-label={step.id + ' USD'} placeholder="Unknown" value={values.usd}
            onChange={e => update(step.id, { usd: e.target.value })} /></label>
        </div>
      })}
    </details>
    {typeof attempt === 'string' ? <p role="alert">{attempt}</p> : attempt && <>
      <output aria-live="polite">
        {time(attempt.current.duration)} estimated · {attempt.current.sessions} sessions · {attempt.current.skipped} skipped · peak {attempt.current.peak}
        {attempt.current.usd === null ? ' · Cost unavailable (' + attempt.current.missing + ' missing)' : ' · USD ' + attempt.current.usd}
      </output>
      <Timeline result={attempt.current} />
      <h2>Compare parallel limits</h2>
      <div className="sr-options">
        {attempt.scenarios.map(s => <div key={s.parallel} data-current={s.parallel === plan.concurrency}>
          <strong>{s.parallel} {s.parallel === plan.concurrency && '· current'}</strong>
          <span>{time(s.duration)}</span>
          <small>Peak {s.peak}</small>
        </div>)}
      </div>
      <p>Lowest limit with the shortest simulated time · {attempt.fastest.parallel}.
        Total time waiting for slots across steps · {time(attempt.current.wait)}.</p>
      <div className="sr-head">
        <button className="zf-btn" disabled={running || plan.concurrency === attempt.fastest.parallel}
          onClick={() => apply(attempt.fastest.parallel)}>Set workflow limit to {attempt.fastest.parallel}</button>
        <button className="zf-btn" onClick={() => download(attempt.current)}>Download simulation</button>
      </div>
      <p>The report includes step IDs and deployment names. Task text stays out of the report.
        Estimates reset when step IDs or deployments change. Simulated failures never affect live runs.</p>
    </>}
  </details>
}
