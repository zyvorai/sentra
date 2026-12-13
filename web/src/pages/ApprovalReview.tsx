// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useEffect, useState } from 'react'
import { decideApproval, getSessionCockpit, listApprovals, type ApprovalItem } from '../api/agents'
import { ChangesetDiff } from '../components/merion/ChangesetDiff'
import { useToastContext } from '../contexts/ToastContext'
import { checkReview, sameRequest } from '../lib/approvalReview'
import { summarizeChangeset } from '../lib/changeset'
import { formatUserError } from '../utils/apiError'

async function actionFor(a: ApprovalItem) {
  if (a.planned_action != null || a.kind !== 'changeset') return a.planned_action ?? null
  const cockpit = await getSessionCockpit(a.session_id)
  return cockpit.pending_approvals?.find(p => p.id === a.id)?.planned_action ?? null
}

export default function ApprovalReview({ approval, refresh }: { approval: ApprovalItem; refresh: () => Promise<void> }) {
  const toast = useToastContext()
  const [original] = useState(approval)
  const [planned, setPlanned] = useState<unknown>(null)
  const [loading, load] = useState(true)
  const [busy, submit] = useState(false)
  const [error, fail] = useState('')
  const [comment, edit] = useState('')
  const [choice, choose] = useState<'approved' | 'denied' | null>(null)
  const [sent, finish] = useState(false)
  const stale = !sameRequest(original, approval)
  const changes = original.kind === 'changeset'
  const missing = changes && !summarizeChangeset(planned)

  useEffect(() => {
    let active = true
    actionFor(original).then(value => {
      if (active) setPlanned(value)
    }).catch(e => {
      if (active) fail(formatUserError(e))
    }).finally(() => { if (active) load(false) })
    return () => { active = false }
  }, [original])

  async function confirm() {
    if (!choice || busy || sent || stale || loading) return
    submit(true)
    fail('')
    try {
      const fresh = (await listApprovals()).find(a => a.id === original.id)
      const verifyAction = fresh && sameRequest(original, fresh) && !(choice === 'denied' && missing)
      const latest = verifyAction ? await actionFor(fresh) : planned
      checkReview(original, fresh, planned, latest, choice, Date.now())
      const response = await decideApproval(original.id, { decision: choice, comment: comment.trim() || 'console ' + choice })
      finish(true)
      if (response && typeof response === 'object' && 'apply_error' in response && response.apply_error) {
        toast.error('Approved, but the change could not be applied. Check decision history.')
      } else toast.success(choice === 'approved' ? 'Approval recorded' : 'Denial recorded')
    } catch (e) {
      fail(formatUserError(e))
      choose(null)
    } finally {
      await refresh()
      submit(false)
    }
  }

  if (stale) return <p role="alert">Request changed. Close and reopen this review before deciding.</p>
  if (sent) return <p role="status">Decision recorded. Refresh the queue if this request remains visible.</p>
  return <fieldset className="sn-appr-body aq-review" disabled={busy}>
    <p>Request {original.id} · {new Date(original.created_at).toLocaleString()}</p>
    {original.preview && <section>
      <strong>Request preview · {original.preview.kind}</strong>
      {original.preview.fields.map((field, i) => <div key={i}><strong>{field.label}</strong><pre>{field.value}</pre></div>)}
    </section>}
    {loading ? <p>Loading details…</p> : changes ?
      missing ? <p>Change details unavailable. Close and reopen to retry.</p> : <ChangesetDiff planned={planned} />
      : planned != null && <section><strong>Planned action</strong><pre>{JSON.stringify(planned, null, 2)}</pre></section>}
    {original.kind === 'egress' && <p>Approval applies to the waiting request only.</p>}
    <label>Decision note (optional)
      <textarea className="sn-input" rows={2} value={comment} disabled={!!choice} onChange={e => edit(e.target.value)} />
    </label>
    <p>The note is recorded in the audit log and may be sent to the agent. Leave out secrets.</p>
    {error && <p role="alert">{error}</p>}
    {choice ? <>
      <strong>{choice === 'approved' ? 'Approve' : 'Deny'} this request for {original.subject || original.kind}?</strong>
      <div className="sn-appr-actions">
        <button className="zf-btn" onClick={() => choose(null)}>Back</button>
        <button className="zf-btn zf-btn-primary" onClick={confirm}>{choice === 'approved' ? 'Confirm approval' : 'Confirm denial'}</button>
      </div>
    </> : <div className="sn-appr-actions">
      <button className="zf-btn" disabled={loading} onClick={() => choose('denied')}>Deny</button>
      <button className="zf-btn zf-btn-primary" disabled={loading || missing} onClick={() => choose('approved')}>Approve</button>
    </div>}
  </fieldset>
}
