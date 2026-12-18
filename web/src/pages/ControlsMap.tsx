// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useEffect, useState } from 'react'
import { getControlsMap, type ControlsReport } from '../api/agentGateway'
import { STATUS_LABEL, controlRows, coverageText, shortFramework } from '../lib/controlsMap'
import { formatUserError } from '../utils/apiError'

/** Admin: which controls each agent has on, and the published risks each control speaks to. */
export default function ControlsMap() {
  const [report, setReport] = useState<ControlsReport | null>(null)
  const [error, setError] = useState('')
  const [attempt, retry] = useState(0)

  useEffect(() => {
    let active = true
    getControlsMap()
      .then(r => { if (active) { setReport(r); setError('') } })
      .catch(e => { if (active) setError(formatUserError(e)) })
    return () => { active = false }
  }, [attempt])

  return <section className="glass-panel gov-box" aria-labelledby="controls-title">
    <h2 id="controls-title">Controls map</h2>
    {error ? <>
      <p role="alert">Could not load the controls map: {error}</p>
      <button type="button" className="zf-btn" onClick={() => retry(attempt + 1)}>Try again</button>
    </> : !report ? <p>Loading…</p> : <>
      <p>{report.disclaimer}</p>
      <ul className="gov-controls" aria-label="Controls that belong to the runtime">
        {report.runtime.map(c => <li key={c.id}>
          <strong>{c.title}</strong> <span className={`gov-status gov-status-${c.status}`}>{STATUS_LABEL[c.status]}</span>
          <div>{c.detail}</div>
          <div className="gov-chips">{c.maps.map(m => <span key={m.framework + m.ref} className="gov-chip" title={m.title ?? undefined}>{shortFramework(m.framework)} {m.ref}</span>)}</div>
        </li>)}
      </ul>
      <div className="gov-table-wrap">
        <table className="gov-table">
          <caption className="sr-only">Controls, the risks they map to and how many agents have each on</caption>
          <thead><tr><th scope="col">Control</th><th scope="col">Maps to</th><th scope="col">On for</th></tr></thead>
          <tbody>
            {controlRows(report).map(r => <tr key={r.id}>
              <th scope="row">{r.title}<div className="gov-note">{r.summary}</div></th>
              <td><div className="gov-chips">{r.refs.map(x => <span key={x} className="gov-chip">{x}</span>)}</div></td>
              <td>{coverageText(r)}</td>
            </tr>)}
          </tbody>
        </table>
      </div>
      <details>
        <summary>Per agent ({report.agents.length})</summary>
        {report.agents.length === 0 ? <p>No agents are deployed.</p> : report.agents.map(a => <details key={a.name} className="gov-agent">
          <summary>{a.name} <span className="gov-note">{a.tally.enforced ?? 0} on · {a.tally.partial ?? 0} partly · {a.tally.off ?? 0} off</span></summary>
          <ul>
            {report.controls.map(c => {
              const s = a.controls[c.id]
              return s ? <li key={c.id}>{c.title}: <span className={`gov-status gov-status-${s.status}`}>{STATUS_LABEL[s.status]}</span> <span className="gov-note">{s.detail}</span></li> : null
            })}
          </ul>
        </details>)}
      </details>
    </>}
  </section>
}
