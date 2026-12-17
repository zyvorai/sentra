// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import type { DayBucket } from '../lib/agentOverview'

/** Stacked bars of runs per day, drawn with CSS so they keep their proportions at any width. The shape is for a glance;
    the same numbers are in an sr-only table, and the legend next to the chart names each part (colour is never the
    only signal). */
export function RunsBars({ days }: { days: DayBucket[] }) {
  const total = (d: DayBucket) => d.completed + d.failed + d.other
  const max = Math.max(1, ...days.map(total))
  const all = days.reduce((n, d) => n + total(d), 0)
  return (
    <div className="relative overflow-hidden">
      <div className="sn-bars" role="img" aria-label={`${all} runs in the last ${days.length} days`}>
        {days.map((d) => (
          <div key={d.start} className="sn-bar-col" aria-hidden>
            <div className="sn-bar-plot">
              <div className="sn-bar" style={{ height: `${(total(d) / max) * 100}%` }} title={`${d.label}: ${total(d)}`}>
                {d.failed > 0 ? <span style={{ flexGrow: d.failed, background: 'var(--zf-danger)' }} /> : null}
                {d.other > 0 ? <span style={{ flexGrow: d.other, background: 'var(--zf-link)' }} /> : null}
                {d.completed > 0 ? <span style={{ flexGrow: d.completed, background: 'var(--zf-success)' }} /> : null}
              </div>
            </div>
            <span className="sn-bar-n">{total(d) || ''}</span>
            <span className="sn-bar-label">{d.label}</span>
          </div>
        ))}
      </div>
      <table className="sr-only">
        <caption>Runs per day</caption>
        <thead>
          <tr><th scope="col">Day</th><th scope="col">Completed</th><th scope="col">Failed</th><th scope="col">Other</th></tr>
        </thead>
        <tbody>
          {days.map((d) => (
            <tr key={d.start}><th scope="row">{d.label}</th><td>{d.completed}</td><td>{d.failed}</td><td>{d.other}</td></tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
