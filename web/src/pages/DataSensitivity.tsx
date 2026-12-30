// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useEffect, useState } from 'react'
import { Link } from 'react-router'
import { getDataPolicy, type DataPolicyView, type DataRule } from '../api/agentGateway'
import { formatUserError } from '../utils/apiError'

const matches = (r: DataRule) => [
  r.paths?.length && 'paths ' + r.paths.join(', '),
  r.markers?.length && 'text ' + r.markers.join(', '),
  r.detectors?.length && 'detectors ' + r.detectors.join(', '),
].filter(Boolean).join('; ')

export function DataSensitivityCard({ view, error }: { view?: DataPolicyView; error?: string }) {
  const rules = view ? [...view.rules, ...view.content] : []
  return <section className="glass-panel gov-box" aria-labelledby="data-title">
    <h2 id="data-title">Data sensitivity</h2>
    <p>Checked where the host carries an agent’s data. It does not see what an agent reads or writes inside its sandbox, and it does not recognise encoded or reworded content.</p>
    {error && <p role="alert">{error}</p>}
    {!view && !error && <p role="status">Loading data rules…</p>}
    {view && !view.configured && <p>No data policy is configured on the agent runtime.</p>}
    {view?.error && <p role="alert">The configured policy cannot be used: {view.error}</p>}
    {rules.length > 0 && <ul aria-label="Data rules">{rules.map((r, i) => <li key={i}>
      <strong>{r.id} · {r.label}</strong>
      <div>{matches(r)}</div>
      <div>Refuses {r.deny.join(', ') || 'nothing, records only'}{r.allow_agents.length > 0 && ' · allowed: ' + r.allow_agents.join(', ')}</div>
    </li>)}</ul>}
    {view?.configured && <>
      <h3>Recent decisions</h3>
      {view.decisions.length === 0 ? <p>None recorded.</p> :
        <ol className="gov-events" tabIndex={0} aria-label="Recent data decisions">{view.decisions.map(d => <li key={d.seq}>
          <strong>{d.phase === 'denied' ? 'Refused' : 'Allowed'} · {d.detail.access} · {d.detail.agent}</strong>
          <div>{new Date(d.at).toLocaleString()} · {d.detail.rules?.join(', ') || d.detail.reason}
            {d.session_id && <> · <Link className="auth-link" to={'/app/runs/' + encodeURIComponent(d.session_id)}>Open run</Link></>}
          </div>
        </li>)}</ol>}
    </>}
  </section>
}

/** Admin: the data-sensitivity rules in force and who touched classified data. Read only: the rules are a host file. */
export default function DataSensitivity() {
  const [view, setView] = useState<DataPolicyView>()
  const [error, setError] = useState('')

  useEffect(() => {
    getDataPolicy().then(setView).catch(e => setError(formatUserError(e)))
  }, [])

  return <DataSensitivityCard view={view} error={error} />
}
