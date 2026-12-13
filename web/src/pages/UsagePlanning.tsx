// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useMemo, useState } from 'react'
import type { ModelBudgets, UsageView } from '../api/agentGateway'
import { judgeUsage, spendRows } from '../lib/governance'
import { capacity, groups, priced, rate, report, selectModels, sorts, successful, summarize } from '../lib/usagePlan'
import '../styles/usagePlanning.css'

export function BatchPlanner({ view }: { view: UsageView }) {
  const [runs, setRuns] = useState('1')
  const [calls, setCalls] = useState('1')
  const [artifacts, setArtifacts] = useState('0')
  const plan = capacity(view, runs, calls, artifacts)
  return <section className="glass-panel up-panel">
    <h2 className="sn-section">Plan a batch</h2>
    <p>Estimate what fits now. Runs and calls use the last 24 hours. Stored results count across all time.
      This estimate assumes no concurrent work, removals or expiring usage. It reserves nothing.</p>
    <div className="up-fields">
      <label>Requested runs<input className="sn-input" inputMode="numeric" value={runs} onChange={e => setRuns(e.target.value)} /></label>
      <label>Model calls per run<input className="sn-input" inputMode="numeric" value={calls} onChange={e => setCalls(e.target.value)} /></label>
      <label>Stored results per run<input className="sn-input" inputMode="numeric" value={artifacts} onChange={e => setArtifacts(e.target.value)} /></label>
    </div>
    {!plan.rows ? <p role="alert">{plan.error}</p> : <>
      <output aria-live="polite">{plan.shortfall ? plan.shortfall + ' requested runs exceed estimated capacity.' : 'Requested batch fits the reported limits.'}
        {plan.maximum !== null && ' Maximum now · ' + plan.maximum + ' runs. Limited by ' + plan.limiting.join(' and ') + '.'}</output>
      <div className="up-fields">
        {plan.rows.map(r => <div className="up-cell" key={r.metric}>
          <strong>{r.label}</strong>
          <p>Remaining now · {r.remaining ?? 'No limit'}</p>
          <p>After requested batch · {r.projected}{r.max !== null && ' / ' + r.max}</p>
          {r.blocked && <p>Full storage blocks new runs even if they produce no results.</p>}
        </div>)}
      </div>
      {!!plan.shortfall && !!plan.maximum && <button className="zf-btn zf-btn-sm" onClick={() => setRuns(String(plan.maximum))}>
        Use {plan.maximum} runs
      </button>}
    </>}
  </section>
}

function amount(value: number | null) {
  if (value === null) return 'Unavailable'
  return value > 0 && value < .000001 ? '<0.000001' : value.toLocaleString(undefined, { maximumFractionDigits: 6 })
}

export function ModelReview({ raw, fetchedAt }: { raw: Record<string, unknown>; fetchedAt: string }) {
  const { rows, currency } = useMemo(() => spendRows(raw), [raw])
  const judge = judgeUsage(raw)
  const [query, search] = useState('')
  const [group, filter] = useState<keyof typeof groups>('all')
  const [sort, order] = useState<keyof typeof sorts>('cost')
  const visible = selectModels(rows, query, group, sort)
  const totals = summarize(visible)
  const unit = currency ? ' ' + currency : ''
  function download() {
    const text = JSON.stringify(report(visible, currency, fetchedAt), null, 2)
    const a = document.createElement('a')
    a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }))
    a.download = 'model-usage.json'
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 2000)
  }
  return <section className="glass-panel up-panel up-models">
    <h2 className="sn-section">Model spend across all agents</h2>
    <p>All retained audit records · fetched {new Date(fetchedAt).toLocaleString()}.
      The filters below apply to model rows and their totals.</p>
    {typeof raw.failovers === 'number' && <p>Overall failovers · {raw.failovers}</p>}
    {judge && <p>Eval judge · {judge.calls} successful calls, {judge.failed} failed, {judge.tokens.toLocaleString()} tokens.
      Judge activity is separate from agent budgets and the table.</p>}
    <div className="up-fields">
      <label>Endpoint or model<input className="sn-input" type="search" value={query} onChange={e => search(e.target.value)} /></label>
      <label>Show<select className="sn-input" value={group} onChange={e => filter(e.target.value as keyof typeof groups)}>
        {Object.entries(groups).map(([k,v]) => <option value={k} key={k}>{v}</option>)}
      </select></label>
      <label>Sort highest first<select className="sn-input" value={sort} onChange={e => order(e.target.value as keyof typeof sorts)}>
        {Object.entries(sorts).map(([k,v]) => <option value={k} key={k}>{v}</option>)}
      </select></label>
    </div>
    {!visible.length ? <p>{rows.length ? 'No matching models.' : 'No model calls recorded yet.'}</p> : <>
      <div className="up-fields" aria-live="polite">
        <div className="up-cell"><strong>{visible.length} of {rows.length} model rows</strong>
          <p>{totals.calls} provider calls · {totals.failureRate} failed</p>
          <p>{totals.hits} cache hits · {totals.hitRate} of requests</p></div>
        <div className="up-cell"><strong>{totals.complete ? 'Recorded cost' : 'Partial or unavailable cost'} · {amount(totals.knownCost)}{unit}</strong>
          <p>{totals.covered} of {totals.ok} successful calls confirmed priced</p>
          {!!totals.unknown && <p>Unknown coverage for {totals.unknown} calls</p>}</div>
      </div>
      <div className="sn-table-wrap" tabIndex={0} role="region" aria-label="Model metrics">
        <table className="sn-table">
          <thead><tr>{['Endpoint','Model','Calls','Failed','Failure rate','Tokens','Missing token reports','Avg latency (ms)',
            'Priced / successful','Recorded cost' + unit,'Cache hits','Reported savings' + unit].map(title => <th key={title}>{title}</th>)}</tr></thead>
          <tbody>{visible.map(r => <tr key={JSON.stringify([r.host,r.model])}>
            <td>{r.host}</td><td>{r.model}</td><td>{r.calls}</td><td>{r.failed}</td><td>{rate(r.failed,r.calls)}</td>
            <td>{r.tokens.toLocaleString()}</td><td>{r.unreported ?? '—'}</td><td>{r.latency ?? '—'}</td>
            <td>{priced(r) ?? '?'} / {successful(r)}</td>
            <td>{amount(r.cost)}{r.cost !== null && priced(r) !== successful(r) && ' (partial or unknown)'}</td>
            <td>{r.cacheHits}</td><td>{amount(r.saved)}</td>
          </tr>)}</tbody>
        </table>
      </div>
      <p>Costs cover priced calls only. Savings depend on configured prices. Missing telemetry is marked with a dash.</p>
      <button className="zf-btn zf-btn-sm" onClick={download}>Download filtered JSON</button>
      <p>The report includes endpoint and model names. Review before sharing.</p>
    </>}
  </section>
}

export function BudgetCaps({ view }: { view: ModelBudgets }) {
  const unit = view.currency ? ' ' + view.currency : ''
  const cap = (used: number, max: number | null, money = false) =>
    max === null ? '—' : `${money ? amount(used) : used} of ${money ? amount(max) : max}`
  return <section className="glass-panel up-panel">
    <h2 className="sn-section">Agent budgets · last 24 hours</h2>
    <p>Each agent with a model budget and how much of every cap it has used. Budgets are set in the prices file.</p>
    {!view.agents.length ? <p>No registered agent has a budget.</p> : <div className="sn-table-wrap" tabIndex={0} role="region" aria-label="Agent budgets">
      <table className="sn-table">
        <thead><tr>{['Agent', 'Cap', 'Calls', 'Cost' + unit, 'Used', 'State'].map(t => <th key={t}>{t}</th>)}</tr></thead>
        <tbody>{view.agents.flatMap(a => a.scopes.map(s => <tr key={a.agent + s.scope}>
          <td>{a.agent}{!a.own_budget && ' (default)'}</td><td>{s.scope}</td>
          <td>{cap(s.calls.used, s.calls.max)}</td><td>{cap(s.cost.used, s.cost.max, true)}</td>
          <td>{Math.round(s.fraction * 100)}%</td><td>{s.reached ? 'Reached' : s.warn ? 'Near the cap' : 'Within'}</td>
        </tr>))}</tbody>
      </table>
    </div>}
    {!!view.users.length && <p>Per-person allowances: {view.users.map(u => u.user).join(', ')}.</p>}
  </section>
}
