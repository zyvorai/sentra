// Copyright 2027 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import type { ReleaseScore, ReleaseView } from '../../api/agentGateway'
import { costPerPass } from '../../lib/evalTrends'

const HEADLINE: Record<ReleaseView['state'], string> = {
  evaluating: 'is being scored',
  held: 'is held back',
  released: 'was released',
  superseded: 'was superseded',
}

const describeScore = (s: ReleaseScore) => {
  const perPass = costPerPass(s.cost * s.total, s.passed)
  return `${Math.round(s.quality)}% (${s.passed}/${s.total}), $${s.cost.toFixed(4)} a case` +
    `${perPass === null ? '' : `, $${perPass.toFixed(4)} a passed case`}${s.errors ? `, ${s.errors} could not run` : ''}`
}

/** The agent's latest deploy that golden sets looked at: its state, why, and the scores against the version that was live. */
export default function GatedRelease({ release }: { release: ReleaseView }) {
  const short = release.version.slice(0, 8)
  return (
    <section className="sn-canary sn-release" data-state={release.state} aria-label="Golden set release">
      <p>
        <strong>Golden set:</strong> version <code>{short}</code> {HEADLINE[release.state]}.
        {release.state === 'held' && release.live_version ? <> <code>{release.live_version.slice(0, 8)}</code> keeps serving.</> : null}
        {release.state === 'evaluating' ? ' The live version keeps serving until it passes.' : null}
      </p>
      {release.reason ? <p>{release.reason}</p> : null}
      {release.evals.length > 0 ? (
        <ul aria-label={`Scores of ${short}`}>
          {release.evals.map((v) => (
            <li key={v.eval_id}>
              <strong>{v.eval}</strong>: {v.reason ? 'failed' : 'passed'}
              <br />
              <code>{short}</code> {describeScore(v.candidate)}
              <br />
              <code>{release.baseline_version.slice(0, 8)}</code> {describeScore(v.baseline)}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  )
}
