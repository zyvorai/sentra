// Copyright 2027 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { useEffect, useState } from 'react'
import { listEvalRevisions, updateEval, type EvalCaseRevision, type EvalSet } from '../../api/agentGateway'
import { useToastContext } from '../../contexts/ToastContext'
import { formatUserError } from '../../utils/apiError'
import { toastFailure } from '../../utils/toastError'
import { checkLabel } from '../../lib/evals'

/** The cases the set had before each change, and putting one of them back. */
export default function History({ set, onChanged }: { set: EvalSet; onChanged: () => void }) {
  const toast = useToastContext()
  const [items, setItems] = useState<EvalCaseRevision[] | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const revision = set.revision ?? 1

  useEffect(() => {
    let current = true
    listEvalRevisions(set.id)
      .then((r) => { if (current) { setItems(r.items); setError('') } })
      .catch((e) => { if (current) setError(formatUserError(e)) })
    return () => { current = false }
  }, [set.id, revision])

  const restore = async (earlier: EvalCaseRevision) => {
    if (!window.confirm(`Replace the current cases with those of revision ${earlier.revision}?`)) return
    setBusy(true)
    try {
      await updateEval(set.id, { cases: earlier.cases, revision })
      toast.success(`Cases of revision ${earlier.revision} restored`)
      onChanged()
    } catch (e) {
      toastFailure(toast, 'Could not restore the cases', e)
    } finally {
      setBusy(false)
    }
  }

  return <section className="eval-compare" aria-label="Earlier cases">
    <h3>Earlier cases</h3>
    <p>Current revision {revision}. The cases replaced by the last 20 changes are kept. Restoring makes a new revision.</p>
    {error ? <p role="alert">Could not load earlier cases: {error}</p>
      : items === null ? <p>Loading…</p>
      : items.length === 0 ? <p>No earlier cases are kept for this eval.</p>
      : <ul className="sn-eval-results">{items.map((r) => <li key={r.revision}>
        <details>
          <summary>Revision {r.revision}: {r.cases.length} case{r.cases.length === 1 ? '' : 's'}, replaced {new Date(r.replaced_at).toLocaleString()}</summary>
          <ul>{r.cases.map((c, i) => <li key={i}><strong>{c.name}</strong>: {c.checks.map(checkLabel).join(', ')}</li>)}</ul>
        </details>
        <button type="button" className="zf-btn zf-btn-ghost zf-btn-sm" disabled={busy} onClick={() => void restore(r)}>Restore revision {r.revision}</button>
      </li>)}</ul>}
  </section>
}
