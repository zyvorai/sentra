// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useMemo, useState } from 'react'
import type { DiffRow } from '../lib/runCompare'
import { changeReport, describeChange, filters, selectChanges, type Order } from '../lib/stepChanges'

function delta(value: number | null) {
  return value === null ? '—' : (value > 0 ? '+' : '') + value
}

export default function StepChanges({ rows, limited }: { rows: DiffRow[]; limited: boolean }) {
  const [filter, setFilter] = useState<keyof typeof filters>('all')
  const [order, setOrder] = useState<Order>('trace')
  const [search, setSearch] = useState('')
  const [limit, setLimit] = useState(50)
  const changes = useMemo(() => rows.map(describeChange), [rows])
  const shown = useMemo(() => selectChanges(changes,filter,order,search), [changes,filter,order,search])
  const count = (key: keyof typeof filters) => changes.filter(c => c.flags[key]).length
  function download() {
    const blob = new Blob([JSON.stringify(changeReport(shown,limited),null,2)], {type:'application/json'})
    const link = document.createElement('a')
    link.href = URL.createObjectURL(blob)
    link.download = 'step-changes.json'
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href),2000)
  }
  return <section className="glass-panel p-5 space-y-3" style={{overflowWrap:'anywhere'}}>
    <h2 className="sn-section">Step changes · {count('changed')} of {rows.length}</h2>
    <p>{count('adverse')} new failures or denials · {count('slower')} slower · {count('tokens')} used more tokens</p>
    <p className="sn-row-meta" style={{whiteSpace:"normal"}}>Changes are B minus A. Steps align by action and subject, falling back to host or model.
      A dash means measurements cannot be compared. Token totals use matching reported components.</p>
    <div className="flex flex-wrap gap-2">
      <input className="sn-select max-w-full" aria-label="Search steps" placeholder="Action, subject, host or model"
        value={search} onChange={e => { setSearch(e.target.value); setLimit(50) }} />
      <select className="sn-select max-w-full" aria-label="Step filter" value={filter}
        onChange={e => { setFilter(e.target.value as keyof typeof filters); setLimit(50) }}>
        {Object.entries(filters).map(([id,label]) => <option key={id} value={id}>{label}</option>)}
      </select>
      <select className="sn-select max-w-full" aria-label="Step order" value={order}
        onChange={e => { setOrder(e.target.value as Order); setLimit(50) }}>
        <option value="trace">Trace order</option>
        <option value="latency">Largest latency increase</option>
        <option value="tokens">Largest token increase</option>
      </select>
      <button className="zf-btn zf-btn-sm" disabled={!shown.length} onClick={download}>Export filtered JSON</button>
    </div>
    <p role="status">Showing {Math.min(limit,shown.length)} of {shown.length} matching steps. Export includes all matches without names or IDs.</p>
    {!rows.length ? <p>Neither run recorded any steps.</p> : !shown.length ? <p>No steps match these filters.</p> :
      <ol aria-label="Step differences">
        {shown.slice(0,limit).map(({row,index,latency,tokens,flags}) => {
          const s = row.a ?? row.b!
          return <li key={index} className="py-3 space-y-1">
            <strong>#{index+1} · {s.action}</strong> {s.subject}
            <p>{row.kind === 'only-a' ? 'Removed · ' : row.kind === 'only-b' ? 'Added · ' : ''}
              A {row.a?.outcome ?? '—'} → B {row.b?.outcome ?? '—'} {flags.adverse && ' · New failure or denial'}</p>
            <p className="sn-row-meta" style={{whiteSpace:"normal"}}>Latency (ms) {delta(latency)} · Tokens {delta(tokens)}</p>
            {(row.a?.model || row.b?.model) && <p>Model {row.a?.model ?? '—'} → {row.b?.model ?? '—'}</p>}
            {(row.a?.host || row.b?.host) && <p>Host {row.a?.host ?? '—'} → {row.b?.host ?? '—'}</p>}
          </li>
        })}
      </ol>}
    {shown.length > limit && <button className="zf-btn" onClick={() => setLimit(limit+50)}>Show 50 more</button>}
  </section>
}
