// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useEffect, useRef, useState } from 'react'
import { skillVersions, type AgentManifest } from '../../api/agents'
import { verifyPins, type PinResult } from '../../lib/releaseSkills'

export default function ReleaseSkills({
  live,
  candidate,
}: {
  live: AgentManifest
  candidate: AgentManifest
}) {
  const [results, set] = useState<PinResult[]>([])
  const [working, busy] = useState(false)
  const controller = useRef<AbortController | null>(null)
  useEffect(() => () => controller.current?.abort(), [])
  async function check() {
    const c = new AbortController()
    controller.current = c
    busy(true)
    set([])
    const rows = await verifyPins(live, candidate, c.signal, skillVersions)
    if (!c.signal.aborted) {
      set(rows)
      busy(false)
    }
  }
  if (!live.skills?.length && !candidate.skills?.length) return null
  const issues = results.filter((row) => row.status !== 'Current' && row.status !== 'Historical')
  return (
    <section className="glass-panel rr-panel" aria-label="Skill verification">
      <h2>Skill availability</h2>
      <p>
        Check published versions for both promotion and rollback. Historical versions can be valid. The
        operator’s scope policy still determines access. This separate catalog check is excluded from the
        download.
      </p>
      {working ? (
        <button
          className="zf-btn"
          onClick={() => {
            controller.current?.abort()
            busy(false)
          }}
        >
          Stop verification
        </button>
      ) : (
        <button className="zf-btn" onClick={() => void check()}>
          Verify skill pins
        </button>
      )}
      {!!results.length && (
        <p role="status">
          {results.length} references checked · {issues.length} need review
        </p>
      )}
      {results.map((r, i) => (
        <div className="rr-row" key={i}>
          <strong>
            {r.side} · {r.ref}
          </strong>
          <span>{r.status}</span>
          <span>
            {r.executables !== undefined &&
              (r.scope || 'Base') + ' · ' + r.executables + ' executable files'}
          </span>
        </div>
      ))}
    </section>
  )
}
