// Copyright 2027 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { useState } from 'react'
import { updateEval, type EvalGate, type EvalSet } from '../../api/agentGateway'
import { useToastContext } from '../../contexts/ToastContext'
import { toastFailure } from '../../utils/toastError'
import { gateOf } from '../../lib/evals'

/** The settings that make a set golden: what holds a new version back, and what happens when the live one regresses. */
export default function GatePanel({ set, onChanged }: { set: EvalSet; onChanged: () => void }) {
  const toast = useToastContext()
  const [drop, setDrop] = useState(String(set.gate?.max_drop ?? 10))
  const [cost, setCost] = useState(set.gate?.max_cost_increase === undefined ? '' : String(set.gate.max_cost_increase))
  const [perPass, setPerPass] = useState(set.gate?.max_cost_per_pass_increase === undefined ? '' : String(set.gate.max_cost_per_pass_increase))
  const [rollback, setRollback] = useState(!!set.gate?.rollback)
  const [busy, setBusy] = useState(false)
  const built = gateOf(drop, cost, rollback, perPass)

  const save = async (gate: EvalGate | null) => {
    setBusy(true)
    try {
      await updateEval(set.id, { gate })
      toast.success(gate ? 'Golden set saved' : 'This eval no longer gates deploys')
      onChanged()
    } catch (e) {
      toastFailure(toast, 'Could not change the gate', e)
    } finally {
      setBusy(false)
    }
  }

  return <section className="eval-compare" aria-label="Release gate">
    <h3>Release gate</h3>
    <p>{set.gate
      ? 'A golden set: a new version of the agent goes live only if it passes.'
      : 'Not a golden set: deploys go live without running it.'}</p>
    <div className="ec-grid">
      <label>Pass rate may drop (points)<input className="sn-input" inputMode="decimal" value={drop} onChange={(e) => setDrop(e.target.value)} /></label>
      <label>Cost per case may rise (%, empty: no limit)<input className="sn-input" inputMode="decimal" value={cost} onChange={(e) => setCost(e.target.value)} /></label>
      <label>Cost per passed case may rise (%, empty: no limit)<input className="sn-input" inputMode="decimal" value={perPass} onChange={(e) => setPerPass(e.target.value)} /></label>
    </div>
    <label><input type="checkbox" checked={rollback} onChange={(e) => setRollback(e.target.checked)} /> Roll back the live version when a later run shows a regression</label>
    <p>Without this, a regression on a nightly or manual run only raises an alert. A version an admin made live by hand is never rolled back.</p>
    {'error' in built && <p role="alert">{built.error}</p>}
    <div className="sn-card-actions">
      <button type="button" className="zf-btn zf-btn-sm" disabled={busy || 'error' in built} onClick={() => 'gate' in built && void save(built.gate)}>Save gate</button>
      {set.gate && <button type="button" className="zf-btn zf-btn-ghost zf-btn-sm" disabled={busy} onClick={() => void save(null)}>Remove gate</button>}
    </div>
  </section>
}
