// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router'
import { getAgent, spawnEphemeral, type AgentManifest, type SessionView } from '../api/agents'
import { buildRequest, ceilings, startForm, summary, type EphemeralForm } from '../lib/ephemeral'
import { formatUserError } from '../utils/apiError'
import { Notice } from '../components/ui'
import '../styles/ephemeral.css'

function Pick({ legend, items, chosen, onChange, none }: { legend: string; items: string[]; chosen: string[]; onChange: (v: string[]) => void; none: string }) {
  return <fieldset className="eph-pick">
    <legend>{legend}</legend>
    {!items.length && <p>{none}</p>}
    {items.map(i => <label key={i} className="eph-check">
      <input type="checkbox" checked={chosen.includes(i)} onChange={e => onChange(e.target.checked ? [...chosen, i] : chosen.filter(x => x !== i))} />{i}
    </label>)}
  </fieldset>
}

/** A throwaway child agent for one task, started from a running run. It can only be narrower than the agent it comes from. */
export default function EphemeralPanel({ session }: { session: SessionView }) {
  const navigate = useNavigate()
  const [base, setBase] = useState<AgentManifest | null>(null)
  const [form, setForm] = useState<EphemeralForm | null>(null)
  const [open, setOpen] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    let live = true
    getAgent(session.agent).then(a => { if (live) { setBase(a.manifest); setForm(startForm(a.manifest)) } })
      .catch(() => { if (live) setError('Could not read the agent this run belongs to.') })
    return () => { live = false }
  }, [session.agent])

  const built = base && form ? buildRequest(form, base) : null
  const set = (part: Partial<EphemeralForm>) => setForm(f => f && { ...f, ...part })
  async function start(e: React.FormEvent) {
    e.preventDefault()
    if (!built || 'error' in built) return setError(built && 'error' in built ? built.error : '')
    setBusy(true); setError('')
    try {
      const r = await spawnEphemeral(session.id, built.request)
      navigate('/app/runs/' + encodeURIComponent(r.session.id))
    } catch (err) { setError(formatUserError(err)) } finally { setBusy(false) }
  }
  const max = base ? ceilings(base) : null

  return <section className="glass-panel eph" aria-label="Ephemeral agent">
    <h2 className="sn-section">Spawn a throwaway agent</h2>
    <p>Run one task in a temporary child of {session.agent}. It is narrower than its parent, its requests come out of this run&rsquo;s own budget, and it is retired when it ends.</p>
    {!open ? <button className="zf-btn" disabled={!base} onClick={() => setOpen(true)}>Set up a child agent</button> : form && base && max && <form onSubmit={start}>
      <label>Task input (JSON)<textarea className="sn-input" rows={4} value={form.input} onChange={e => set({ input: e.target.value })} spellCheck={false} /></label>
      <div className="eph-row">
        <label>Requests (1 to {max.calls})<input className="sn-input" inputMode="numeric" value={form.calls} onChange={e => set({ calls: e.target.value })} /></label>
        <label>Lifetime in seconds (30 to {max.ttl})<input className="sn-input" inputMode="numeric" value={form.ttl} onChange={e => set({ ttl: e.target.value })} /></label>
        <label>Write limit (optional{max.writes !== null ? `, at most ${max.writes}` : ''})<input className="sn-input" inputMode="numeric" value={form.writes} onChange={e => set({ writes: e.target.value })} /></label>
      </div>
      <Pick legend="Hosts it may reach" items={base.egress_allow_hosts ?? []} chosen={form.hosts} onChange={hosts => set({ hosts })} none="The agent has no allowed hosts." />
      <Pick legend="Credentials it may use (none unless you tick them)" items={base.credentials ?? []} chosen={form.credentials} onChange={credentials => set({ credentials })} none="The agent has no credentials." />
      <Pick legend="Skills" items={base.skills ?? []} chosen={form.skills} onChange={skills => set({ skills })} none="The agent has no skills." />
      {built && 'request' in built && <><h3>It will:</h3><ul>{summary(built.request).map(s => <li key={s}>{s}</li>)}</ul></>}
      {built && 'error' in built && <Notice tone="error">{built.error}</Notice>}
      {error && <p role="alert">{error}</p>}
      <div className="eph-row">
        <button className="zf-btn" type="submit" disabled={busy || !built || 'error' in built}>Start child agent</button>
        <button className="zf-btn zf-btn-ghost" type="button" onClick={() => setOpen(false)}>Cancel</button>
      </div>
    </form>}
    {!open && error && <p role="alert">{error}</p>}
  </section>
}
