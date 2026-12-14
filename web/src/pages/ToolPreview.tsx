// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useState } from 'react'
import { Link } from 'react-router'
import type { ToolServer, ToolPin, DryRunReport } from '../api/agentGateway'
import {
  decisions,
  diagnostics,
  historyRows,
  impactReport,
  preview,
  selectTools,
  type Policy,
} from '../lib/toolPreview'
import './toolPreview.css'

function download(value: unknown) {
  const link = document.createElement('a')
  link.href = URL.createObjectURL(
    new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' }),
  )
  link.download = 'tool-policy-impact.json'
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 1000)
}

export function ToolPreview({
  server,
  draft,
  pins,
}: {
  server: ToolServer
  draft: Policy
  pins: ToolPin[] | null
}) {
  const [length, change] = useState('0')
  const [query, search] = useState('')
  const [filter, select] = useState('')
  const [limit, show] = useState(12)
  const valid = /^\d{1,6}$/.test(length)
  const rows = preview(server, draft, pins, Number(length))
  const visible = selectTools(rows, query, filter)
  const issues = diagnostics(rows, draft.rules).filter((d) => !d.matches || d.overridden)
  const report = impactReport(rows, draft.rules)
  return (
    <section className="tp-preview" aria-label="Policy preview">
      <h3 className="sn-section">Preview rule changes</h3>
      <p>
        Simulate one call per registered tool. No calls are sent. This checks rules and known definition
        holds only. Other broker limits still apply.
      </p>
      <div className="tp-controls">
        <label>
          Reason length after trimming
          <input
            className="sn-input"
            inputMode="numeric"
            value={length}
            onChange={(e) => change(e.target.value)}
          />
        </label>
        <button type="button" className="zf-btn" onClick={() => change('0')}>
          No reason
        </button>
        <button type="button" className="zf-btn" onClick={() => change('10')}>
          Valid reason
        </button>
      </div>
      {!valid ? (
        <p role="alert">Enter a whole character count from 0 to 999999.</p>
      ) : (
        <>
          <p role="status">
            {report.changed} of {rows.length} tools change behavior · {report.overlaps} match multiple
            rules · {report.unmatchedRules} rules match nothing
          </p>
          {issues.map((d) => (
            <p key={d.number}>
              Rule {d.number} ·{' '}
              {d.matches === 0
                ? 'No registered tools match.'
                : 'Refusal takes priority for ' + d.overridden + ' of ' + d.matches + ' matches.'}
            </p>
          ))}
          <div className="tp-controls">
            <input
              className="sn-input"
              type="search"
              aria-label="Find a tool"
              placeholder="Find a tool"
              value={query}
              onChange={(e) => {
                search(e.target.value)
                show(12)
              }}
            />
            <select
              className="sn-input"
              aria-label="Preview filter"
              value={filter}
              onChange={(e) => {
                select(e.target.value)
                show(12)
              }}
            >
              <option value="">All registered tools</option>
              <option value="changed">Changed behavior</option>
              <option value="overlap">Multiple matching rules</option>
              <option value="unmatched">No matching rule</option>
              <option value="refusal">Draft refusals or holds</option>
            </select>
          </div>
          {!visible.length && <p>No matching tools.</p>}
          {visible.slice(0, limit).map(({ name, before, after, changed }) => (
            <article key={name}>
              <strong>
                {name}
                {changed ? ' · Changed' : ''}
              </strong>
              <p>
                Saved · {decisions[before.decision]} → Draft · {decisions[after.decision]}
              </p>
              <p>
                Draft rules · {after.hits.join(', ') || 'None'}{' '}
                {after.rule !== after.decision && ' · ' + decisions[after.rule]}
              </p>
            </article>
          ))}
          {visible.length > limit && (
            <button className="zf-btn" type="button" onClick={() => show(limit + 12)}>
              Show more tools
            </button>
          )}
          <button
            className="zf-btn"
            type="button"
            onClick={() =>
              download({
                ...report,
                reasonLength: Number(length),
                dryRun: draft.dryRun,
                pinTools: draft.pinTools,
              })
            }
          >
            Export all preview counts
          </button>
        </>
      )}
    </section>
  )
}

export function ToolHistory({ report }: { report: DryRunReport }) {
  const [query, search] = useState('')
  const [action, select] = useState('')
  const [limit, show] = useState(10)
  const rows = historyRows(report, query, action)
  return (
    <section className="tp-preview" aria-label="Dry run history">
      <h3 className="sn-section">Dry run history</h3>
      <p>
        {report.would_have_blocked} recorded events across saved policies. The gateway returns details
        for up to 200 recent events. These counts do not predict draft results.
      </p>
      <details>
        <summary>Totals by tool</summary>
        {Object.entries(report.by_tool).map(([name, n]) => (
          <p key={name}>
            {name} · {n}
          </p>
        ))}
      </details>
      <div className="tp-controls">
        <input
          className="sn-input"
          type="search"
          aria-label="Find past calls"
          placeholder="Tool or session ID"
          value={query}
          onChange={(e) => {
            search(e.target.value)
            show(10)
          }}
        />
        <select
          className="sn-input"
          aria-label="Recorded action"
          value={action}
          onChange={(e) => {
            select(e.target.value)
            show(10)
          }}
        >
          <option value="">All actions</option>
          {[...new Set(report.items.map((r) => r.would))].map(
            (v) =>
              v && (
                <option key={v} value={v}>
                  {v.replaceAll('_', ' ')}
                </option>
              ),
          )}
        </select>
      </div>
      <p role="status">
        {rows.length} of {report.items.length} recent events
      </p>
      {rows.slice(0, limit).map((r, i) => (
        <article key={i}>
          <strong>
            {r.tool || 'Unknown tool'} · {r.would?.replaceAll('_', ' ') || 'Unknown action'}
          </strong>
          <p>{r.at}</p>
          {r.session_id && (
            <Link className="auth-link" to={'/app/runs/' + encodeURIComponent(r.session_id)}>
              Open run · {r.session_id}
            </Link>
          )}
        </article>
      ))}
      {rows.length > limit && (
        <button type="button" className="zf-btn" onClick={() => show(limit + 10)}>
          More events
        </button>
      )}
    </section>
  )
}
