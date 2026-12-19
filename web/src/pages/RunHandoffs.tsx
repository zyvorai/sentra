// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router'
import { listAgents, type AgentRecord, type SessionView } from '../api/agents'
import { confirmHandoff, reviewHandoff, type Review } from '../api/runHandoffs'
import { finished } from '../lib/operationsLab'
import { assignments, handoffs, queues, workload, type Assignment } from '../lib/runHandoffs'

type Props = { sessions: SessionView[]; now: number; canWrite: boolean; from: string }

function Composer({ sessions, from }: Pick<Props, 'sessions' | 'from'>) {
  const [agents, setAgents] = useState<AgentRecord[]>([])
  const [sourceId, select] = useState(from)
  const [destination, target] = useState('')
  const [assignment, assign] = useState<Assignment>('verification')
  const [brief, edit] = useState('')
  const [include, share] = useState(false)
  const [review, preview] = useState<Review>()
  const [error, warn] = useState('')
  const [busy, lock] = useState(false)
  const [created, show] = useState('')
  const [reload, refresh] = useState(0)
  const [loading, loadingAgents] = useState(true)
  const guard = useRef(false)
  const existing = review && sessions.find(s => s.request_id === review.ticket.request.request_id &&
    s.agent === review.ticket.request.agent && s.agent_version === review.ticket.expected_digest_sha256.slice(0, 12))
  const sources = sessions.filter(s => finished(s.status))
  const source = sources.find(s => s.id === sourceId)
  const candidates = agents.filter(a => a.name !== source?.agent)
  const recipient = candidates.find(a => a.name === destination)

  useEffect(() => {
    let live = true
    listAgents().then(data => {
      if (live) setAgents(data.items ?? [])
    }).catch(() => {
      if (live) warn('Unable to load deployments. Refresh to retry.')
    }).finally(() => { if (live) loadingAgents(false) })
    return () => { live = false }
  }, [reload])

  async function submit() {
    if (guard.current || existing || !source || !recipient) return
    guard.current = true
    lock(true)
    warn('')
    show('')
    try {
      if (!review) {
        preview(await reviewHandoff(source, recipient, assignment, brief, include))
        return
      }
      const result = await confirmHandoff(review)
      if (!result.run) {
        warn(result.error ?? 'Start not confirmed. Check Runs before retrying.')
        return
      }
      show(result.run.id)
      preview(undefined)
      edit('')
      share(false)
      target('')
      select('')
    } catch {
      warn(review ? 'Cannot revalidate the source. Check access and review the source again.' :
        'Could not prepare the request. Check the deployment digest, source and optional host report.')
    } finally {
      guard.current = false
      lock(false)
    }
  }

  return <section className="glass-panel p-5 space-y-3">
    <h2 className="sn-section">Start a specialist follow-up</h2>
    <p>Each follow-up starts a new cold session. The recipient gets your brief and optional counts.
      The source ID is included in the request ID. No conversation, credentials or approval decisions are copied.</p>
    <fieldset className="space-y-3" disabled={busy || !!review}>
      <div className="grid gap-3 md:grid-cols-2">
        <label>Finished source
          <select className="sn-select block w-full" value={source?.id ?? ''} onChange={e => {
            select(e.target.value); target(''); edit(''); share(false); warn(''); show('')
          }}>
            <option value="">Select a run</option>
            {sources.map(s => <option key={s.id} value={s.id}>{s.agent} · {s.status} · {new Date(s.updated_at).toLocaleString()} · {s.id.slice(0, 8)}</option>)}
          </select>
        </label>
        <label>Recipient deployment
          <select className="sn-select block w-full" value={destination} disabled={!source || loading} onChange={e => target(e.target.value)}>
            <option value="">{loading ? 'Loading…' : 'Choose another agent'}</option>
            {candidates.map(a => <option key={a.name} value={a.name}>{a.name} · {a.version}</option>)}
          </select>
        </label>
      </div>
      <div className="flex gap-3 flex-wrap">
        {source && <Link target="_blank" rel="noreferrer" className="auth-link" to={'/app/runs/' + encodeURIComponent(source.id)}>Read source run</Link>}
        <button className="zf-btn zf-btn-sm zf-btn-ghost" disabled={loading} onClick={() => {
          loadingAgents(true); setAgents([]); target(''); warn(''); refresh(x => x + 1)
        }}>Refresh deployments</button>
      </div>
      {recipient && <p>Recipient role · {recipient.manifest.role ?? 'unspecified'} · Egress · {recipient.manifest.egress_mode ?? 'check policy'}</p>}
      <label className="block">Assignment
        <select className="sn-select block" value={assignment} onChange={e => assign(e.target.value as Assignment)}>
          {Object.keys(assignments).map(a => <option key={a} value={a}>{a}</option>)}
        </select>
      </label>
      <p>{assignments[assignment]}</p>
      <label className="block">Brief for the recipient
        <textarea className="sn-input block w-full" rows={4} maxLength={4000} value={brief}
          placeholder="Describe the facts, constraints and deliverable. Omit secrets."
          onChange={e => edit(e.target.value)}/>
      </label>
      <label><input type="checkbox" checked={include} onChange={e => share(e.target.checked)}/> Include source status and host report counts</label>
    </fieldset>
    {sourceId && !source && <p role="alert">Source unavailable. Choose a visible finished run.</p>}
    {review && <>
      <h3 className="font-semibold">Review request for {review.ticket.request.agent}</h3>
      <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-all text-xs">{JSON.stringify(review.ticket, null, 2)}</pre>
      <p>This run may incur costs. The recipient retains its deployed permissions. The advice-only instruction is advisory.</p>
      <button className="zf-btn zf-btn-ghost" disabled={busy} onClick={() => { preview(undefined); warn('') }}>Edit and generate a new ID</button>
    </>}
    <button className="zf-btn zf-btn-primary" disabled={busy || !!existing || !recipient || !source || !brief.trim()} onClick={submit}>
      {busy ? 'Working…' : review ? 'Start with reviewed request ID' : 'Preview handoff'}
    </button>
    {existing && <p role="status">A run matches this request. <Link className="auth-link"
      to={'/app/runs/' + encodeURIComponent(existing.id)}>Review existing session</Link></p>}
    {error && !existing && <p role="alert">{error}</p>}
    {created && <p role="status"><Link className="auth-link" to={'/app/runs/' + encodeURIComponent(created)}>Open new specialist run</Link></p>}
  </section>
}

export default function RunHandoffs({ sessions, now, canWrite, from }: Props) {
  const [filter, choose] = useState('')
  const [recipient, focus] = useState('')
  const rows = handoffs(sessions, now)
  const names = [...new Set(rows.map(r => r.agent).concat(recipient).filter(Boolean))].sort()
  const matches = rows.filter(r => (!filter || r.queue === filter) && (!recipient || r.agent === recipient))
  const summary = workload(matches)
  return <div className="space-y-4">
    {canWrite && <Composer key={from} sessions={sessions} from={from}/>}
    <h2 className="sn-section">Visible handoffs · {matches.length}</h2>
    <p>Links use request IDs for navigation. Confirm provenance in the run records.
      A quiet run may still be working. Overdue takes precedence over waiting.</p>
    <div className="sn-filters">
      <select className="sn-select" aria-label="Handoff state" value={filter} onChange={e => choose(e.target.value)}>
        <option value="">All states</option>
        {Object.entries(queues).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
      </select>
      <select className="sn-select" aria-label="Recipient" value={recipient} onChange={e => focus(e.target.value)}>
        <option value="">All recipients</option>
        {names.map(n => <option key={n}>{n}</option>)}
      </select>
      <a className="zf-btn zf-btn-ghost" download="handoff-counts.json"
        href={'data:application/json;charset=utf-8,' + encodeURIComponent(JSON.stringify(summary, null, 2))}>Export filtered counts</a>
    </div>
    <div className="glass-panel sn-table-wrap">
      <table className="sn-table">
        <thead><tr><th>Source</th><th>Assignment</th><th>Recipient</th><th>State</th><th>Updated</th></tr></thead>
        <tbody>{matches.map(row => <tr key={row.id}>
          <td>{row.source ? <Link className="auth-link" to={'/app/runs/' + encodeURIComponent(row.source.id)}>{row.source.agent}</Link> : 'Unavailable'}</td>
          <td>{row.assignment}</td>
          <td><Link className="auth-link" to={'/app/runs/' + encodeURIComponent(row.id)}>{row.agent} · {row.version}</Link></td>
          <td>{queues[row.queue]} · {row.status}</td>
          <td>{new Date(row.updated).toLocaleString()}</td>
        </tr>)}</tbody>
      </table>
      {!matches.length && <p className="sn-empty p-5">No matching handoffs in visible history.</p>}
    </div>
  </div>
}
