// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import type { AgentHistory, DotOutcome } from '../lib/agentOverview'

const WORD: Record<DotOutcome, string> = { ok: 'completed', failed: 'failed', live: 'in progress', stopped: 'stopped' }

/** An agent's latest runs as small marks, oldest first. The shape differs as well as the colour (filled for completed, a
    ring for failed, a dash for stopped, a hollow dot for in progress), and a sentence says the same in words. */
export function OutcomeDots({ history }: { history: AgentHistory }) {
  const n = history.dots.length
  return (
    <span className="sn-dots">
      <span className="sn-dots-row" aria-hidden>
        {history.dots.map((d, i) => (
          <span key={i} className={`sn-dot-mark sn-dot-mark-${d}`} title={WORD[d]} />
        ))}
      </span>
      <span className="sr-only">
        Last {n} run{n === 1 ? '' : 's'}: {history.completed} completed, {history.failed} failed
      </span>
    </span>
  )
}
