// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useState } from 'react'
import { Link } from 'react-router'
import { activeInventory, capacity, demand, waves } from '../../lib/releaseImpact'
import type { ReleaseData } from '../../lib/releaseSources'
import type { AgentRecord } from '../../api/agents'

function Estimate({ title, value: v }: { title: string; value: ReturnType<typeof capacity> }) {
  return (
    <article className="rr-item">
      <strong>{title}</strong>
      <p>
        {v.active} already active ·{' '}
        {v.headroom === null ? 'No agent cap set' : v.headroom + ' free slots'} · {v.accepted} of{' '}
        {v.requested} starts fit
      </p>
      <p>
        {v.blocked} above the limit {v.over > 0 && '· Existing load exceeds cap by ' + v.over}
      </p>
      <p>
        New sessions and target pool · {v.cells} cells ·{' '}
        {v.cpu === null ? 'Template sizing' : v.cpu + ' vCPU · ' + v.memory + ' MiB'} · {v.gpu} GPU
      </p>
    </article>
  )
}

export default function ReleaseImpact({ data, target }: { data: ReleaseData; target: AgentRecord }) {
  const [starts, setStarts] = useState('5')
  const [rollback, setRollback] = useState('1')
  const [limit, show] = useState(8)
  const groups = data.sessions && activeInventory(data.live.name, data.sessions, data.records)
  const active = groups?.reduce((n, g) => n + g.count, 0)
  const first = demand(starts),
    second = demand(rollback)
  const model =
    active !== undefined && first !== null && second !== null
      ? waves(data.live.manifest, target.manifest, active, first, second)
      : null
  return (
    <section className="glass-panel rr-panel" aria-label="Release capacity">
      <h2>Promotion and rollback capacity</h2>
      {!groups ? (
        <p role="alert">Session inventory unavailable. Refresh the snapshot to estimate headroom.</p>
      ) : (
        <>
          <p>
            All visible non-terminal sessions count toward the agent limit across versions, including
            hibernated sessions. The performance window does not limit this inventory.
          </p>
          <details>
            <summary>
              {active} active across {groups.length} versions
            </summary>
            {groups.slice(0, limit).map((g) => (
              <article className="rr-item" key={g.version}>
                <strong>
                  {g.version || 'Unknown version'} ·{' '}
                  {g.version === data.live.version
                    ? 'Live'
                    : g.version === target.version
                      ? 'Candidate'
                      : g.known
                        ? 'Earlier version'
                        : 'Missing from history'}
                </strong>
                <p>
                  {g.count} active · {g.hibernated} hibernated
                </p>
                <Link className="auth-link" to={'/app/runs/' + encodeURIComponent(g.latest)}>
                  Inspect latest active run
                </Link>
              </article>
            ))}
            {limit < groups.length && (
              <button className="zf-btn" onClick={() => show(limit + 8)}>
                More active versions
              </button>
            )}
          </details>
          <div className="rr-options">
            <label>
              New starts
              <input
                className="sn-input"
                inputMode="numeric"
                value={starts}
                onChange={(e) => setStarts(e.target.value)}
              />
            </label>
            <label>
              Extra starts after rollback
              <input
                className="sn-input"
                inputMode="numeric"
                value={rollback}
                onChange={(e) => setRollback(e.target.value)}
              />
            </label>
          </div>
          {model ? (
            <>
              <div className="rr-pair">
                <Estimate title="Stay on live" value={model.baseline} />
                <Estimate title="Promote candidate" value={model.candidate} />
              </div>
              <Estimate title="Roll back after promotion" value={model.rollback} />
              <p role="status">
                Change in starts that fit · {model.candidate.accepted - model.baseline.accepted} ·
                Rollback starts above cap · {model.rollback.blocked}
              </p>
            </>
          ) : (
            <p role="alert">Use whole numbers from 0 to 99999 for both scenarios.</p>
          )}
          <p>
            Rollback assumes every accepted candidate start remains active. Each resource estimate covers
            only the new starts in that step plus its replenished warm pool. Existing workload, per-user
            limits, pauses and physical availability can affect actual placement.
          </p>
          <p>Scenario inputs are local and excluded from the release download.</p>
          <Link className="auth-link" to="/app/agents/pools">
            Inspect current warm pools
          </Link>
        </>
      )}
    </section>
  )
}
