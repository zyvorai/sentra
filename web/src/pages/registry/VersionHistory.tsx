// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { Link } from 'react-router'
import { reviewLink } from '../../lib/releaseReview'
import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  endCanary,
  getAgentBom,
  getCanary,
  getRelease,
  listAgentVersions,
  listEvalRuns,
  promoteAgentVersion,
  startCanary,
  startShadowRun,
  type AgentVersions,
  type CanaryView,
  type EvalRun,
  type ReleaseView,
} from '../../api/agentGateway'
import type { AgentRecord } from '../../api/agents'
import { useAuth } from '../../contexts/AuthContext'
import { useToastContext } from '../../contexts/ToastContext'
import { bomFileName } from '../../lib/agentBom'
import { ago } from '../../lib/agentOverview'
import { abortRuleText, abortedNotice, CANARY_SHARES, describeStats } from '../../lib/canary'
import { latestRatePerVersion, promoteVerdict } from '../../lib/promote'
import { diffManifest, previousVersion, scoreTrend } from '../../lib/versionDiff'
import type { RegistryEntry } from '../../lib/registry'
import { formatUserError } from '../../utils/apiError'
import { toastFailure } from '../../utils/toastError'
import { Notice, Pill } from '../../components/ui'
import GatedRelease from './GatedRelease'
import ShadowResults from './ShadowResults'

/** Every deployed version of one agent, newest first. An admin can make any of them live (a rollback is
 *  making an older one live); the latest eval of each version is shown, and a version the evals do not back asks for a second click.
 *  The runtime enforces the same rule (`require_eval`), so a direct API call cannot skip it by accident. */
export default function VersionHistory({ entry, onChanged }: { entry: RegistryEntry; onChanged: () => void }) {
  const toast = useToastContext()
  const { user } = useAuth()
  const admin = user?.role === 'admin'
  const name = entry.agent.name
  const [data, setData] = useState<AgentVersions | null>(null)
  const [runs, setRuns] = useState<EvalRun[]>([])
  const [error, setError] = useState<string | null>(null)
  const [confirm, setConfirm] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [gateWhy, setGateWhy] = useState<string | null>(null)
  const [replays, setReplays] = useState(0)
  const [release, setRelease] = useState<ReleaseView | null>(null)
  /** The version the golden set refused to make live, and why: the next click on it overrides. */
  const [refused, setRefused] = useState<{ version: string; why: string } | null>(null)
  const [canary, setCanary] = useState<CanaryView | null>(null)
  const [canaryFor, setCanaryFor] = useState<string | null>(null)
  const [share, setShare] = useState<number>(10)
  const [canaryWhy, setCanaryWhy] = useState<string | null>(null)

  const load = useCallback(async () => {
    const [v, r, c, g] = await Promise.allSettled([listAgentVersions(name), listEvalRuns(), getCanary(name), getRelease(name)])
    if (v.status === 'fulfilled') {
      setData(v.value)
      setError(null)
    } else {
      setError(formatUserError(v.reason))
    }
    if (r.status === 'fulfilled') setRuns(r.value.items ?? [])
    if (c.status === 'fulfilled') setCanary(c.value)
    if (g.status === 'fulfilled') setRelease(g.value)
  }, [name])

  useEffect(() => {
    void load()
  }, [load])

  // Scoring runs in the background, so look again until it is done.
  useEffect(() => {
    if (release?.state !== 'evaluating') return
    const timer = setTimeout(() => void load(), 5000)
    return () => clearTimeout(timer)
  }, [release, load])

  const rates = useMemo(() => latestRatePerVersion(runs, name), [runs, name])
  const trend = useMemo(() => scoreTrend(runs, name, data?.items ?? []), [runs, name, data])
  const stats = useMemo(() => new Map(entry.versions.map((v) => [v.version, v])), [entry.versions])

  /** `enforce` asks the runtime to refuse a version the evals do not back; the override click sends it off. */
  const replay = async (version: string) => {
    setBusy(version)
    try {
      await startShadowRun(name, version)
      toast.success('Replaying recent runs on this version. Results appear below.')
      setReplays((n) => n + 1)
    } catch (e) {
      toastFailure(toast, 'Could not start the replay', e)
    } finally {
      setBusy(null)
    }
  }

  /** Saves the version's CycloneDX bill of materials as a file. */
  const downloadBom = async (version: string) => {
    setBusy(version)
    try {
      const bom = await getAgentBom(name, version)
      const url = URL.createObjectURL(new Blob([JSON.stringify(bom, null, 2)], { type: 'application/vnd.cyclonedx+json' }))
      const link = document.createElement('a')
      link.href = url
      link.download = bomFileName(name, version)
      link.click()
      URL.revokeObjectURL(url)
    } catch (e) {
      toastFailure(toast, 'Could not download the bill of materials', e)
    } finally {
      setBusy(null)
    }
  }

  /** Starts a canary. The runtime holds back a version the evals do not back; the second click starts it anyway. */
  const beginCanary = async (version: string, skipEvalGate: boolean) => {
    setBusy(version)
    try {
      await startCanary(name, version, share, skipEvalGate)
      toast.success(`${share}% of new sessions now run ${version.slice(0, 8)}`)
      setCanaryFor(null)
      setCanaryWhy(null)
      await load()
    } catch (e) {
      const why = formatUserError(e)
      if (!skipEvalGate && (why.includes('eval gate') || why.includes('golden set'))) setCanaryWhy(why.replace(/^.*eval gate:\s*/, ''))
      else toastFailure(toast, 'Could not start the canary', e)
    } finally {
      setBusy(null)
    }
  }

  const stopCanary = async () => {
    setBusy('canary')
    try {
      await endCanary(name)
      toast.success('The canary has ended. The live version serves every new session.')
      await load()
    } catch (e) {
      toastFailure(toast, 'Could not end the canary', e)
    } finally {
      setBusy(null)
    }
  }

  const promote = async (version: string, enforce: boolean, override = false) => {
    setBusy(version)
    try {
      await promoteAgentVersion(name, version, enforce, override)
      toast.success(`Version ${version.slice(0, 8)} is live`)
      setConfirm(null)
      setGateWhy(null)
      setRefused(null)
      await load()
      onChanged()
    } catch (e) {
      const why = formatUserError(e)
      if (!override && why.includes('golden set')) {
        setRefused({ version, why })
        void load()
      } else if (enforce && why.includes('eval gate')) {
        setConfirm(version)
        setGateWhy(why.replace(/^.*eval gate:\s*/, ''))
      } else {
        toastFailure(toast, 'Could not change the live version', e)
      }
    } finally {
      setBusy(null)
    }
  }

  if (error) return <Notice tone="error">Could not load versions: {error}</Notice>
  if (!data) return <p className="sn-empty">Loading…</p>

  return (
    <>
    {canary?.state === 'active' ? (
      <div className="sn-canary" role="status">
        <p>
          <strong>Canary:</strong> {canary.percent}% of new sessions run <code>{canary.version.slice(0, 8)}</code> since {ago(canary.started_at)}.
        </p>
        <p>This version: {describeStats(canary.canary)}. Live: {describeStats(canary.live)}.</p>
        <p className="sn-muted">{abortRuleText(canary)}{canary.eval_gate_skipped ? ' It was started without the eval gate.' : ''}</p>
        {admin ? (
          <button type="button" className="zf-btn zf-btn-ghost zf-btn-sm" disabled={busy !== null} onClick={() => void stopCanary()}>
            End canary
          </button>
        ) : null}
      </div>
    ) : abortedNotice(canary) ? (
      <Notice tone="info">{abortedNotice(canary)}</Notice>
    ) : null}
    {release ? <GatedRelease release={release} /> : null}
    {trend.length > 1 ? (
      <p className="sn-trend" aria-label={`Eval pass rate by version, oldest first: ${trend.map((p) => `${p.version.slice(0, 8)} ${p.rate}%`).join(', ')}`}>
        <span>Eval pass rate</span>
        <svg viewBox="0 0 100 24" preserveAspectRatio="none" aria-hidden="true" focusable="false">
          <polyline points={trend.map((p, i) => `${(i / (trend.length - 1)) * 100},${22 - (p.rate / 100) * 20}`).join(' ')} />
        </svg>
        <span>{trend.map((p) => `${p.rate}%`).join(' → ')}</span>
      </p>
    ) : null}
    <ul className="sn-history" aria-label={`Versions of ${name}`}>
      {data.items.map((v) => {
        const live = v.version === data.live
        const verdict = live ? null : promoteVerdict(rates, data.live, v.version)
        const stat = stats.get(v.version)
        const rate = rates.get(v.version)
        const gated = !live && release?.version === v.version ? release.state : null
        return (
          <li key={v.version} data-live={live || undefined}>
            <div className="sn-history-row">
              <code>{v.version.slice(0, 8)}</code>
              <span>{ago(v.created_at)}</span>
              <span>{stat ? `${stat.runs} run${stat.runs === 1 ? '' : 's'}` : 'no runs'}</span>
              <span title="Pass rate of the latest eval on this version">{rate === undefined ? 'no eval' : `eval ${rate}%`}</span>
              {gated === 'held' ? <Pill tone="bad">held</Pill> : gated === 'evaluating' ? <Pill tone="idle">scoring</Pill> : null}
              <span className="sn-history-actions">
              <button type="button" className="zf-btn zf-btn-ghost zf-btn-sm" disabled={busy !== null}
                title="Run this agent's recent finished runs again on this version (writes are refused) and compare"
                onClick={() => void replay(v.version)}>Replay recent runs</button>
              {admin ? (
                <button type="button" className="zf-btn zf-btn-ghost zf-btn-sm" disabled={busy !== null}
                  title="Download this version's bill of materials (CycloneDX 1.6): template, pinned skills, model, hosts and settings"
                  onClick={() => void downloadBom(v.version)}>Bill of materials</button>
              ) : null}
              {admin && !live && canary?.state !== 'active' ? (
                <button type="button" className="zf-btn zf-btn-ghost zf-btn-sm" disabled={busy !== null}
                  title="Send a share of new sessions to this version while the live one serves the rest"
                  onClick={() => { setCanaryFor(canaryFor === v.version ? null : v.version); setCanaryWhy(null) }}>Start canary</button>
              ) : null}
              {live ? (
                <Pill tone="live">live</Pill>
              ) : (
                <button
                  type="button"
                  className="zf-btn zf-btn-ghost zf-btn-sm"
                  disabled={busy !== null}
                  onClick={() => {
                    if (refused?.version === v.version) void promote(v.version, false, true)
                    else if (confirm === v.version) void promote(v.version, false)
                    else if (verdict?.kind === 'regression') setConfirm(v.version)
                    else void promote(v.version, true)
                  }}
                >
                  {refused?.version === v.version ? 'Override and make live' : confirm === v.version ? 'Make live anyway' : 'Make live'}
                </button>
              )}
              </span>
            </div>
            <Changes items={data.items} version={v.version} />
            {canaryFor === v.version ? (
              <div className="sn-canary-start">
                <label>
                  Share of new sessions{' '}
                  <select value={share} onChange={(e) => setShare(Number(e.target.value))}>
                    {CANARY_SHARES.map((n) => <option key={n} value={n}>{n}%</option>)}
                  </select>
                </label>
                <button type="button" className="zf-btn zf-btn-primary zf-btn-sm" disabled={busy !== null}
                  onClick={() => void beginCanary(v.version, canaryWhy !== null)}>
                  {canaryWhy !== null ? 'Start anyway' : 'Start'}
                </button>
                {canaryWhy ? <p className="sn-card-warn" role="alert">The runtime held this back: {canaryWhy}.</p> : null}
              </div>
            ) : null}
            {!live && <Link className="auth-link" to={reviewLink(name,v.version)}>Review release</Link>}
            {refused?.version === v.version ? (
              <p className="sn-card-warn" role="alert">
                Not made live: {refused.why}. Overriding makes it live anyway and is journaled.
              </p>
            ) : null}
            {refused?.version !== v.version && confirm === v.version && gateWhy ? (
              <p className="sn-card-warn" role="alert">
                The runtime held this back: {gateWhy}.
              </p>
            ) : null}
            {refused?.version !== v.version && !gateWhy && verdict?.kind === 'regression' && confirm === v.version ? (
              <p className="sn-card-warn" role="alert">
                Its latest eval passes {verdict.drop} points less often than the live version ({verdict.rate}% against{' '}
                {verdict.liveRate}%).
              </p>
            ) : null}
          </li>
        )
      })}
    </ul>
    <ShadowResults agent={name} refresh={replays} />
    </>
  )
}

/** What this version changed in the manifest against the one deployed before it. */
function Changes({ items, version }: { items: AgentRecord[]; version: string }) {
  const prev = previousVersion(items, version)
  const here = items.find((v) => v.version === version)
  if (!prev || !here) return null
  const changes = diffManifest(prev.manifest, here.manifest)
  return (
    <details className="sn-changes">
      <summary>{changes.length === 0 ? `No manifest changes since ${prev.version.slice(0, 8)}` : `${changes.length} manifest change${changes.length === 1 ? '' : 's'} since ${prev.version.slice(0, 8)}`}</summary>
      {changes.length > 0 ? (
        <dl>
          {changes.map((c) => (
            <div key={c.field}>
              <dt>{c.field}</dt>
              <dd><del>{c.before}</del> <ins>{c.after}</ins></dd>
            </div>
          ))}
        </dl>
      ) : null}
    </details>
  )
}
