// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import type { EvalRun, EvalSet } from '../../api/agentGateway'
import { evalTrend } from '../../lib/evalTrends'

/** Pass rate and cost per case, version by version. */
export default function Trends({ set, runs }: { set: EvalSet; runs: EvalRun[] }) {
  const rows = evalTrend(set, runs)
  return <section className="eval-compare" aria-label="Cost and quality by version">
    <h3>Cost and quality by version</h3>
    {rows.length === 0 ? <p>No complete run of the current cases yet.</p> : <>
      <p>The latest complete run of the current cases for each version, oldest first.</p>
      <div style={{ overflowX: 'auto' }}>
        <table className="w-full text-left text-sm">
          <thead><tr><th scope="col">Version</th><th scope="col">Runs</th><th scope="col">Pass rate</th><th scope="col">Cost per case</th><th scope="col">Cost per passed case</th></tr></thead>
          <tbody>{rows.map((r) => <tr key={r.agentVersion}>
            <th scope="row"><code>{r.agentVersion.slice(0, 8)}</code></th>
            <td>{r.runs}</td>
            <td><meter min={0} max={1} value={r.passRate} aria-hidden="true" /> {Math.round(r.passRate * 100)}%</td>
            <td>{r.costPerCase === null ? 'not priced' : `$${r.costPerCase.toFixed(4)}`}</td>
            <td>{r.costPerPass !== null ? `$${r.costPerPass.toFixed(4)}` : r.costPerCase === null ? 'not priced' : 'nothing passed'}</td>
          </tr>)}</tbody>
        </table>
      </div>
    </>}
  </section>
}
