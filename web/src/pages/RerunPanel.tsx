// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useEffect, useId, useState } from 'react'
import { useNavigate } from 'react-router'
import { Play } from 'lucide-react'
import { createSession, getAgent, type SessionView } from '../api/agents'
import { inputText, isEdited, parseRerunInput, RERUN_MAX, versionNote } from '../lib/rerun'
import { formatUserError } from '../utils/apiError'
import { useToastContext } from '../contexts/ToastContext'

/** Start a new run of the same agent from a finished run's input, optionally edited. */
export default function RerunPanel({ session }: { session: SessionView }) {
  const navigate = useNavigate()
  const toast = useToastContext()
  const fieldId = useId()
  const [text, setText] = useState(() => inputText(session.input))
  const [live, setLive] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    getAgent(session.agent).then(a => setLive(a.version)).catch(() => setLive(null))
  }, [session.agent])

  async function start() {
    const parsed = parseRerunInput(text)
    if ('error' in parsed) { setError(parsed.error); return }
    setBusy(true); setError('')
    try {
      const run = await createSession({ agent: session.agent, input: parsed.value })
      toast.success(isEdited(session.input, text) ? 'Started a new run with your changes.' : 'Started a new run with the same input.')
      navigate(`/app/runs/${run.id}`)
    } catch (e) { setError(formatUserError(e)) } finally { setBusy(false) }
  }

  return <section className="glass-panel p-6 space-y-3" aria-labelledby="rerun-title">
    <h2 className="sn-section" id="rerun-title">Run again</h2>
    <p className="sn-hint">
      Starts a new run of {session.agent} with the input below. Change it to see how the agent handles a different
      request. It is a real run with the same permissions, so it can send, write and spend like the original.
      {live ? ` ${versionNote(session.agent_version, live)}` : ''}
    </p>
    <label className="block" htmlFor={fieldId}>
      <span className="sn-stat-label">Input (JSON)</span>
    </label>
    <textarea id={fieldId} className="sn-code" rows={8} spellCheck={false} maxLength={RERUN_MAX + 1} value={text} onChange={e => setText(e.target.value)} />
    {error && <p className="sn-note" role="alert">{error}</p>}
    <button type="button" className="zf-btn zf-btn-primary" disabled={busy} onClick={() => void start()}>
      <Play className="w-4 h-4" aria-hidden /> {isEdited(session.input, text) ? 'Start run with changes' : 'Start run again'}
    </button>
  </section>
}
