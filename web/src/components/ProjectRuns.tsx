// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { useState } from 'react'
import { listProjectRuns, type ProjectRun } from '../api/agentGateway'
import { formatUserError } from '../utils/apiError'
import { Notice, Pill } from './ui'

const WHO = { user: 'Asked', agent: 'Answered', error: 'Failed' }

/** The conversations of a project's sessions, newest first, loaded when asked for. */
export default function ProjectRuns({ projectId, mine }: { projectId: string; mine: boolean }) {
  const [runs, setRuns] = useState<{ total: number; items: ProjectRun[] } | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  async function load(offset: number) {
    setBusy(true)
    setError('')
    try {
      const page = await listProjectRuns(projectId, offset, mine)
      setRuns(r => ({ total: page.total, items: offset && r ? [...r.items, ...page.items] : page.items }))
    } catch (err) { setError(formatUserError(err)) }
    setBusy(false)
  }

  return <section aria-label="Project runs">
    <h3>Runs{runs ? ' (' + runs.total + ')' : ''}</h3>
    {mine && <p>Only the runs that are yours are listed.</p>}
    {error && <Notice tone="error">{error}</Notice>}
    {!runs ? <div className="prj-actions"><button className="zf-btn zf-btn-sm" disabled={busy} onClick={() => void load(0)}>Show runs</button></div> : <>
      {runs.total === 0 && <p>No runs yet.</p>}
      <ul className="prj-notes">{runs.items.map(r => <li key={r.session_id}>
        <p><strong>{r.agent}</strong> · {r.status} · {new Date(r.created_at).toLocaleString()} · {r.user_id ?? 'no user'}</p>
        {r.tainted && <p><Pill tone="bad">Read untrusted content</Pill></p>}
        <details>
          <summary>Conversation of run {r.session_id.slice(0, 8)}</summary>
          {r.omitted_turns > 0 && <p>{r.omitted_turns} earlier turns are not shown.</p>}
          {r.unreadable && <p>This run&rsquo;s events could not be read.</p>}
          {r.turns.map((t, i) => <p key={i} className="prj-note-text"><strong>{WHO[t.role]}:</strong> {t.text}{t.truncated && ' (cut short)'}</p>)}
        </details>
      </li>)}</ul>
      {runs.items.length < runs.total && <div className="prj-actions">
        <button className="zf-btn zf-btn-sm" disabled={busy} onClick={() => void load(runs.items.length)}>Show older runs</button>
      </div>}
    </>}
  </section>
}
