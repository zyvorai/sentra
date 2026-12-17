// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useEffect, useId, useState } from 'react'
import { useNavigate } from 'react-router'
import { Play } from 'lucide-react'
import { RunOptions, useSessionStart } from './agents/RunOptions'
import { optionProblem } from '../lib/sessionStart'
import { getAgent, type AgentRecord, type SessionView } from '../api/agents'
import { inputText, isEdited, parseRerunInput, RERUN_MAX, versionNote } from '../lib/rerun'
import { formatUserError } from '../utils/apiError'
import { useToastContext } from '../contexts/ToastContext'

/** Start a new run of the same agent from a finished run's input, optionally edited. */
export default function RerunPanel({ session }: { session: SessionView }) {
  const navigate = useNavigate()
  const toast = useToastContext()
  const fieldId = useId()
  const [text, setText] = useState(() => inputText(session.input))
  const launch = useSessionStart()
  const [live, setLive] = useState<AgentRecord | null>(null)
  const [failed, fail] = useState(false)
  const [attempt, retry] = useState(0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let active = true
    getAgent(session.agent).then(a => {
      if (a.name !== session.agent || !a.manifest) throw Error('Missing agent')
      if (active) setLive(a)
    }).catch(() => { if (active) fail(true) })
    return () => { active = false }
  }, [session.agent, attempt])

  async function start() {
    if (!live || busy) return
    const parsed = parseRerunInput(text)
    if ('error' in parsed) { setError(parsed.error); return }
    setBusy(true); setError('')
    try {
      const run = await launch.start(live, parsed.value, session.id)
      toast.success(isEdited(session.input, text) ? 'Started a new run with your changes.' : 'Started a new run with the same input.')
      navigate(`/app/runs/${run.id}`)
    } catch (e) { setError(formatUserError(e)) } finally { setBusy(false) }
  }

  return <section className="glass-panel p-6 space-y-3" aria-labelledby="rerun-title">
    <h2 className="sn-section" id="rerun-title">Run again</h2>
    <p className="sn-hint">
      Starts a new run of {session.agent} with the input below. Change it to see how the agent handles a different
      request. It uses the live version’s permissions and can send, write and spend.
      {live ? ` ${versionNote(session.agent_version, live.version)}` : ''}
    </p>
    <label className="block" htmlFor={fieldId}>
      <span className="sn-stat-label">Input (JSON)</span>
    </label>
    <textarea disabled={busy} id={fieldId} className="sn-code" rows={8} spellCheck={false} maxLength={RERUN_MAX + 1} value={text} onChange={e => setText(e.target.value)} />
    {live ? <RunOptions agent={live} launch={launch} busy={busy} /> : failed ?
      <button className="zf-btn" onClick={() => { fail(false); retry(attempt+1) }}>Retry loading agent settings</button> :
      <p>Checking live agent settings…</p>}
    {error && <p className="sn-note" role="alert">{error}</p>}
    <button type="button" className="zf-btn zf-btn-primary" disabled={busy || !!optionProblem(live ?? undefined, launch.options, launch.admin)} onClick={() => void start()}>
      <Play className="w-4 h-4" aria-hidden /> {isEdited(session.input, text) ? 'Start run with changes' : 'Start run again'}
    </button>
  </section>
}
