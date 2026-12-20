// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { useRef, useState } from 'react'
import type { CloudCheck } from '../api/cloud'
import { checkLabel, readout, STATUS_GLYPH, STATUS_WORD, summarize } from '../lib/cloud'

/** One cell per preflight check, coloured and marked (glyph and word, never colour alone). The text summary above says what the
    strip shows; the cells are one tab stop with arrow keys (Home and End too), and the readout below speaks the selected check
    in full. The same data is in the list the page puts under the strip. */
export function CheckStrip({ checks }: { checks: CloudCheck[] }) {
  const [at, setAt] = useState(() => Math.max(0, checks.findIndex((c) => c.status !== 'pass')))
  const cells = useRef<(HTMLButtonElement | null)[]>([])
  if (!checks.length) return <p className="cloud-note">{summarize(checks)}</p>
  const i = Math.min(at, checks.length - 1)
  function move(next: number) {
    const to = (next + checks.length) % checks.length
    setAt(to)
    cells.current[to]?.focus()
  }
  function onKey(e: React.KeyboardEvent) {
    const k = e.key
    if (k === 'ArrowRight' || k === 'ArrowDown') move(i + 1)
    else if (k === 'ArrowLeft' || k === 'ArrowUp') move(i - 1)
    else if (k === 'Home') move(0)
    else if (k === 'End') move(checks.length - 1)
    else return
    e.preventDefault()
  }
  return (
    <div className="cloud-strip-wrap">
      <p className="cloud-summary">{summarize(checks)}</p>
      <div className="cloud-strip" role="group" aria-label="Preflight checks. Use the arrow keys to move between them." onKeyDown={onKey}>
        {checks.map((c, n) => (
          <button
            key={c.name}
            ref={(el) => { cells.current[n] = el }}
            type="button"
            className="cloud-cell"
            data-status={c.status}
            data-selected={n === i}
            tabIndex={n === i ? 0 : -1}
            aria-label={`${checkLabel(c.name)}: ${STATUS_WORD[c.status]}`}
            aria-pressed={n === i}
            onClick={() => setAt(n)}
            onFocus={() => setAt(n)}
          >
            <span aria-hidden>{STATUS_GLYPH[c.status]}</span>
          </button>
        ))}
      </div>
      <p className="cloud-readout" aria-live="polite" data-status={checks[i].status}>{readout(checks[i])}</p>
    </div>
  )
}
