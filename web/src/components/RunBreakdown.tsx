// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { formatDuration, type KindTime, type StepKind, type TokenPoint } from '../lib/runTrace'

export const KIND_COLOR: Record<StepKind, string> = {
  model: 'var(--zf-link)',
  tool: 'var(--zf-proof)',
  egress: 'var(--zf-warning)',
  approval: 'var(--zf-brand)',
  other: 'var(--zf-muted)',
}

export const KIND_NAME: Record<StepKind, string> = {
  model: 'Model',
  tool: 'Tool',
  egress: 'Network',
  approval: 'Approval',
  other: 'Action',
}

/** One bar split by kind of step, with a legend that names each part and its time (colour is never the only signal). */
export function TimeSplit({ parts }: { parts: KindTime[] }) {
  const total = parts.reduce((n, p) => n + p.ms, 0)
  return (
    <div className="relative overflow-hidden">
      <div className="sn-split" role="img" aria-label={`Time by step kind, ${formatDuration(total)} in all`}>
        {parts.map((p) => (
          <span key={p.kind} style={{ flexGrow: p.ms, background: KIND_COLOR[p.kind] }} title={`${KIND_NAME[p.kind]}: ${formatDuration(p.ms)}`} />
        ))}
      </div>
      <ul className="sn-legend" aria-label="Time by kind">
        {parts.map((p) => (
          <li key={p.kind}>
            <span className="sn-swatch" style={{ background: KIND_COLOR[p.kind] }} aria-hidden />
            {KIND_NAME[p.kind]}
            <span className="sn-legend-n">{formatDuration(p.ms)} · {Math.round(p.share * 100)}%</span>
          </li>
        ))}
      </ul>
    </div>
  )
}

/** Tokens per model call: prompt and completion stacked. The numbers are in an sr-only table. */
export function TokenBars({ points }: { points: TokenPoint[] }) {
  const max = Math.max(1, ...points.map((p) => p.prompt + p.completion))
  const total = points.reduce((n, p) => n + p.prompt + p.completion, 0)
  return (
    <div className="relative overflow-hidden">
      <div className="sn-tokbars" role="img" aria-label={`${total.toLocaleString()} tokens over ${points.length} model call${points.length === 1 ? '' : 's'}`}>
        {points.map((p) => (
          <div key={p.key} className="sn-tokcol" aria-hidden>
            <div className="sn-tokbar" style={{ height: `${((p.prompt + p.completion) / max) * 100}%` }} title={`Call ${p.label}: ${(p.prompt + p.completion).toLocaleString()} tokens`}>
              {p.completion > 0 ? <span style={{ flexGrow: p.completion, background: 'var(--zf-brand)' }} /> : null}
              {p.prompt > 0 ? <span style={{ flexGrow: p.prompt, background: 'var(--zf-link)' }} /> : null}
            </div>
            <span className="sn-bar-label">{p.label}</span>
          </div>
        ))}
      </div>
      <ul className="sn-legend" aria-label="Legend">
        <li><span className="sn-swatch" style={{ background: 'var(--zf-link)' }} aria-hidden />Prompt</li>
        <li><span className="sn-swatch" style={{ background: 'var(--zf-brand)' }} aria-hidden />Completion</li>
      </ul>
      <table className="sr-only">
        <caption>Tokens per model call</caption>
        <thead><tr><th scope="col">Call</th><th scope="col">Prompt</th><th scope="col">Completion</th></tr></thead>
        <tbody>
          {points.map((p) => (
            <tr key={p.key}><th scope="row">{p.label}</th><td>{p.prompt}</td><td>{p.completion}</td></tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
