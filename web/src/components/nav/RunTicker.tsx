// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { Link } from 'react-router'
import { ShieldQuestion } from 'lucide-react'
import { ago, type AgentPulse } from '../../lib/agentOverview'
import { isPaused } from '../../lib/runStatus'

const MAX_CHIPS = 4

/** A slim strip under the top bar: every unfinished agent (a paused one is marked as waiting, not pulsing), and what is waiting on you. */
export default function RunTicker({ pulse }: { pulse: AgentPulse }) {
  const { active, pending } = pulse
  if (active.length === 0 && pending.length === 0) return null
  const shown = active.slice(0, MAX_CHIPS)
  const extra = active.length - shown.length
  const first = pending[0]

  return (
    <div className="run-ticker" role="status" aria-label="Agents working now">
      {first ? (
        <Link to="/app/approvals" className="run-chip run-chip-ask">
          <ShieldQuestion className="w-3.5 h-3.5" aria-hidden />
          {pending.length === 1 ? '1 approval waiting' : `${pending.length} approvals waiting`}
          <span className="run-chip-meta">longest {ago(first.created_at).replace(' ago', '')}</span>
        </Link>
      ) : null}
      {shown.map((s) => {
        const paused = isPaused(s)
        return (
          <Link key={s.id} to={`/app/runs/${s.id}`} className={paused ? 'run-chip run-chip-paused' : 'run-chip'}>
            <span className={paused ? 'run-dot-paused' : 'run-pulse'} aria-hidden />
            {s.agent}
            <span className="run-chip-meta">
              {paused ? 'waiting ' : ''}
              {ago(s.created_at).replace(' ago', '')}
            </span>
          </Link>
        )
      })}
      {extra > 0 ? (
        <Link to="/app/sessions" className="run-chip run-chip-more">
          +{extra} more
        </Link>
      ) : null}
    </div>
  )
}
