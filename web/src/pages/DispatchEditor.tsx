// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useState } from 'react'
import { costLimit, simulate, timeLimit, type DispatchPolicy, type Quote } from '../lib/dispatchPreview'

const display = (value: number) => Number.isFinite(value) ? value : ''
const empty: Quote = { declined: false, cost: NaN, seconds: NaN }

export default function DispatchEditor({ workers, policy, change }: {
  workers: string[]
  policy: DispatchPolicy
  change: (next: DispatchPolicy) => void
}) {
  const [quotes, set] = useState(new Map<string, Quote>())
  const preview = simulate(policy, workers, quotes)
  function update(name: string, patch: Partial<Quote>) {
    set(new Map(quotes).set(name, { ...empty, ...quotes.get(name), ...patch }))
  }
  return <section className="space-y-3">
    <h3 className="font-semibold">Choose one worker</h3>
    <p>Allow all peer pairs. Quotes are estimates. These limits filter offers and do not meter actual use.</p>
    <div className="grid gap-3 sm:grid-cols-2">
      <label>Maximum cost <input className="sn-input block w-full" type="number" min={0} max={costLimit}
        value={display(policy.max_cost)} onChange={e => change({ ...policy, max_cost: e.target.valueAsNumber })}/></label>
      <label>Maximum seconds <input className="sn-input block w-full" type="number" min={1} max={timeLimit}
        value={display(policy.max_seconds)} onChange={e => change({ ...policy, max_seconds: e.target.valueAsNumber })}/></label>
      <label>Minimum eligible offers <input className="sn-input block w-full" type="number" min={1}
        max={workers.length} value={display(policy.min_offers)}
        onChange={e => change({ ...policy, min_offers: e.target.valueAsNumber })}/></label>
      <label>Prefer <select className="sn-select block w-full" value={policy.prefer}
        onChange={e => change({ ...policy, prefer: e.target.value === 'cost' ? 'cost' : 'seconds' })}>
        <option value="seconds">Shortest time</option><option value="cost">Lowest cost</option>
      </select></label>
    </div>
    {workers.length >= 2 && <details className="space-y-3">
      <summary className="cursor-pointer">Compare sample quotes</summary>
      <p>Local preview only. Sample quotes stay out of team.json. Changing the team clears them.</p>
      {workers.length === 2 && workers.includes('dispatch-economy') && workers.includes('dispatch-express') &&
        <button className="zf-btn zf-btn-ghost" onClick={() => set(new Map([
          ['dispatch-economy', { cost: 100, seconds: 800, declined: false }],
          ['dispatch-express', { cost: 300, seconds: 200, declined: false }],
        ]))}>Load 100 GiB example</button>}
      {workers.map(name => {
        const quote = quotes.get(name) ?? empty
        return <fieldset key={name} className="space-y-2 min-w-0">
          <legend className="break-all font-semibold">{name} · {preview.status.get(name)}</legend>
          <div className="grid grid-cols-2 gap-2">
            {(['cost', 'seconds'] as const).map(k => <label key={k}>{k === 'cost' ? 'Cost' : 'Seconds'}
              <input className="sn-input block w-full" type="number" disabled={quote.declined}
                min={k === 'cost' ? 0 : 1} max={k === 'cost' ? costLimit : timeLimit} value={display(quote[k])}
                onChange={e => update(name, { [k]: e.target.valueAsNumber })}/>
            </label>)}
          </div>
          <label><input type="checkbox" checked={quote.declined}
            onChange={e => update(name, { declined: e.target.checked })}/> Decline</label>
        </fieldset>
      })}
      <p role="status">{preview.errors.length ? preview.errors[0] : preview.winner ?
        'Selected worker · ' + preview.winner : 'Human review · too few eligible offers'}</p>
      {!preview.errors.length && <p className="break-all">Eligible in order · {preview.eligible.join(' → ') || 'None'}</p>}
      <p className="sn-table-sub">Ties use the other metric, then worker name.</p>
      <button className="zf-btn zf-btn-ghost" onClick={() => set(new Map())}>Clear quotes</button>
    </details>}
  </section>
}
