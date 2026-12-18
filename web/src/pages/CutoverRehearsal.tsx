// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useEffect, useState } from 'react'
import { Link } from 'react-router'
import { readEvidence } from '../api/cutover'
import { assess, attestations, fields, lifetime, valid,
  type Assessment, type Attestation, type Evidence, type Model } from '../lib/cutover'

const initial: Model = { remaining: 92160, throughput: 128, dirty: 16, lead: 600, overhead: 60, budget: 300, loss: 20 }
const keys = Object.keys(fields) as (keyof Model)[]

function Forecast({ title, data }: { title: string; data: Assessment['normal'] }) {
  return <article>
    <h3>{title} · {data.speed} MiB/s</h3>
    {data.seconds === null ? <p>Writes meet or exceed transfer speed. No convergence estimate.</p> : <>
      <p><strong>{data.seconds} s downtime</strong> · {data.residual} MiB at freeze</p>
      <p>{data.margin! < 0 ? 'Over by ' + -data.margin! : 'Spare time ' + data.margin} s</p>
    </>}
    <p>Minimum pre-copy time to fit budget · {data.minimumLead === null ? 'No feasible window' : data.minimumLead + ' s'}</p>
  </article>
}

type Props = { review: (plan: Assessment) => void; disabled: boolean }

export default function CutoverRehearsal({ review, disabled }: Props) {
  const [evidence, store] = useState<Evidence>()
  const [loading, lock] = useState(false)
  const [now, tick] = useState(Date.now)
  const [name, select] = useState('')
  const [backend, choose] = useState('')
  const [model, change] = useState(initial)
  const [confirmed, confirm] = useState<Attestation[]>([])
  const [edited, mark] = useState(false)
  useEffect(() => {
    if (!evidence) return
    const timer = setTimeout(() => tick(Date.now()), Math.max(0, evidence.at + lifetime - Date.now()) + 1)
    return () => clearTimeout(timer)
  }, [evidence])
  async function refresh() {
    lock(true)
    store(undefined)
    mark(false)
    confirm([])
    try {
      const next = await readEvidence()
      store(next)
      if (!next.inventory?.some(v => v.name === name)) select('')
      if (!next.capabilities?.some(c => c.backend === backend)) choose('')
      tick(Date.now())
    } finally { lock(false) }
  }
  const plan = valid(model) ? assess(model, name, backend, evidence, confirmed, now) : undefined
  const readyToShare = !!name && !!backend && edited && !!evidence && now - evidence.at < lifetime
  return <section aria-label="Live migration rehearsal">
    <details><summary>Live migration rehearsal · downtime, readiness and rollback</summary>
    <p>Model a single VM before cutover. The sample values are illustrative. Host checks cannot verify the destination.</p>
    <div className="lab-actions">
      <button disabled={loading} onClick={refresh}>{loading ? 'Reading…' : 'Refresh migration evidence'}</button>
      <Link to="/app/migration-readiness">Host checks</Link>
      <Link to="/app/migrations">Migration activity</Link>
    </div>
    {evidence && <p role="status">Captured {new Date(evidence.at).toLocaleTimeString()} · expires in five minutes.
      {!evidence.inventory?.length && ' No VM inventory available.'}
      {!evidence.capabilities?.length && ' No runtime capabilities available.'}</p>}
    <fieldset disabled={loading}>
      <div className="lab-grid">
        <label>Source VM<select value={name} onChange={e => { select(e.target.value); confirm([]); mark(false) }}>
          <option value="">Select a VM</option>
          {evidence?.inventory?.map(v => <option key={v.name} value={v.name}>{v.name} · {v.state}</option>)}
        </select></label>
        <label>Runtime backend<select value={backend} onChange={e => { choose(e.target.value); confirm([]); mark(false) }}>
          <option value="">Select a backend</option>
          {evidence?.capabilities?.map((c, i) => <option value={c.backend} key={i}>{c.backend} · {c.transports.join(', ')}</option>)}
        </select></label>
      </div>
      <div className="lab-grid">{keys.map(key => <label key={key}>{fields[key]}
        <input type="number" min={key === 'budget' || key === 'throughput' ? 1 : 0}
          max={key === 'loss' ? 99 : 1000000000} step="1" value={Number.isNaN(model[key]) ? '' : model[key]}
          onChange={e => { change({ ...model, [key]: e.target.valueAsNumber }); confirm([]); mark(false) }}/>
      </label>)}</div>
      <p>Assumes constant rates and zero writes after freeze. Use zero pre-copy seconds to freeze immediately.</p>
      {plan && <div className="lab-grid">
        <Forecast title="Expected" data={plan.normal}/><Forecast title="Stress" data={plan.stress}/>
      </div>}
      <label><input type="checkbox" checked={edited} disabled={!name || !backend}
        onChange={e => { mark(e.target.checked); confirm([]) }}/> I reviewed the assumptions for this source and backend.</label>
      {(Object.keys(attestations) as Attestation[]).map(key => <label key={key}>
        <input type="checkbox" disabled={!edited} checked={confirmed.includes(key)}
          onChange={e => confirm(e.target.checked ? [...confirmed, key] : confirmed.filter(k => k !== key))}/>
        {' '}{attestations[key]}</label>)}
    </fieldset>
    {!plan ? <p role="alert">Enter whole numbers within the field limits. Budget and throughput must be positive.</p> : <>
      <h3>{edited ? plan.status : 'Sample rehearsal · review inputs'}</h3>
      <ul>{plan.blockers.map(reason => <li key={reason}>• {reason}</li>)}</ul>
      <div className="lab-actions">
        {readyToShare && <a download="cutover-review.json"
          href={'data:application/json;charset=utf-8,' + encodeURIComponent(JSON.stringify(plan, null, 2))}>Download review JSON</a>}
        <button disabled={disabled || !readyToShare} onClick={() => {
          const instant = Date.now()
          tick(instant)
          if (evidence && instant >= evidence.at && instant - evidence.at < lifetime) {
            review(assess(model, name, backend, evidence, confirmed, instant))
          }
        }}>Review with selected agents</button>
      </div>
      <p>Hold cases can be sent for diagnosis. The preview includes rates, timing and gate results, omitting VM names and host addresses.
        Review the agent request before confirming. This planner never starts a migration.</p>
    </>}
    </details>
  </section>
}
