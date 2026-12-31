// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { lazy, Suspense, useState } from 'react'

const Terminal = lazy(() => import('./Terminal'))

/** A shell in a running run's sandbox. Opened by hand, so merely viewing a run leaves no trace in its audit. */
export default function RunTerminal({ sessionId }: { sessionId: string }) {
  const [open, setOpen] = useState(false)
  return (
    <section className="glass-panel p-6" aria-labelledby="rd-term">
      <h2 className="sn-section" id="rd-term">Terminal</h2>
      <p className="sn-hint">
        A shell in this run’s sandbox. What you change there becomes part of the run’s work, and opening it is
        recorded in the audit trail.
      </p>
      <button type="button" className="zf-btn" onClick={() => setOpen((o) => !o)}>
        {open ? 'Close terminal' : 'Open terminal'}
      </button>
      {open ? (
        <div className="mt-4">
          <Suspense fallback={<p className="sn-empty">Loading…</p>}>
            <Terminal vmName="sandbox" path={`/ws/sessions/${encodeURIComponent(sessionId)}/terminal`} />
          </Suspense>
        </div>
      ) : null}
    </section>
  )
}
