// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { useCallback, useEffect, useMemo, useState } from 'react'
import { Link, useParams, useSearchParams } from 'react-router'
import { ArrowLeft, Cpu, Globe, Search, ShieldQuestion, Wrench, Zap } from 'lucide-react'
import { getSession, listAudit, type AuditRow, type SessionView } from '../api/agents'
import { buildTrace, filterSteps, formatDuration, layoutBars, runDurationMs, timeByKind, tokenSeries, type StepShow, TraceStep } from '../lib/runTrace'
import { TERMINAL } from '../lib/agentOverview'
import RunTerminal from '../components/RunTerminal'
import { familyLink } from '../lib/runFamilies'
import { auditLink, windowSize } from '../lib/auditInvestigation'
import { formatUserError } from '../utils/apiError'
import { Notice, Segmented } from '../components/ui'
import { useAuth } from '../contexts/AuthContext'
import RunFeedback from './RunFeedback'
import { startFacts } from '../lib/sessionStart'
import RerunPanel from './RerunPanel'
import { rerunLink, shortId } from '../lib/rerun'
import EphemeralPanel from './EphemeralPanel'
import { canSpawn } from '../lib/ephemeral'
import { displayStatus } from '../lib/runStatus'
import { TimeSplit, TokenBars } from '../components/RunBreakdown'

const KIND_LABEL: Record<TraceStep['kind'], string> = {
  model: 'Model',
  tool: 'Tool',
  egress: 'Network',
  approval: 'Approval',
  other: 'Action',
}

const KIND_ICON: Record<TraceStep['kind'], typeof Cpu> = { model: Cpu, tool: Wrench, egress: Globe, approval: ShieldQuestion, other: Zap }

export default function RunDetail() {
  const { id = '' } = useParams<{ id: string }>()
  const { user } = useAuth()
  const [session, setSession] = useState<SessionView | null>(null)
  const [rows, setRows] = useState<AuditRow[]>([])
  const [error, setError] = useState<string | null>(null)
  const [chainOk, setChainOk] = useState<boolean | null>(null)

  const load = useCallback(async () => {
    try {
      const [s, a] = await Promise.all([getSession(id), listAudit(windowSize, id)])
      setSession(s)
      setRows(a.items ?? [])
      setChainOk(a.chain?.chain_ok ?? null)
      setError(null)
    } catch (e) {
      setError(formatUserError(e))
    }
  }, [id])

  useEffect(() => {
    void load()
  }, [load])

  // Keep refreshing while the run is still going.
  const live = !!session && !TERMINAL.includes(session.status)
  useEffect(() => {
    if (!live) return
    const t = setInterval(() => void load(), 3000)
    return () => clearInterval(t)
  }, [live, load])

  const trace = useMemo(() => buildTrace(rows), [rows])
  // Laid out over every step, so a filtered timeline keeps each bar where it was in the run.
  const bars = useMemo(() => new Map(layoutBars(trace.steps).map((b) => [b.key, b])), [trace.steps])

  // The timeline filter lives in the address, so it survives a reload and can be sent to someone.
  const [params, setParams] = useSearchParams()
  const show: StepShow = params.get('show') === 'problems' ? 'problems' : params.get('show') === 'waiting' ? 'waiting' : 'all'
  const kinds = useMemo(() => (Object.keys(KIND_LABEL) as TraceStep['kind'][]).filter((k) => trace.steps.some((s) => s.kind === k)), [trace.steps])
  const kind = (Object.keys(KIND_LABEL) as TraceStep['kind'][]).find((k) => k === params.get('kind')) ?? ''
  const query = params.get('find') ?? ''
  const shown = useMemo(() => filterSteps(trace.steps, { show, kind, query }), [trace.steps, show, kind, query])
  const filtered = show !== 'all' || kind !== '' || query !== ''
  const setFilter = (changes: Record<string, string>) =>
    setParams((prev) => {
      const next = new URLSearchParams(prev)
      for (const [k, v] of Object.entries(changes)) {
        if (v) next.set(k, v)
        else next.delete(k)
      }
      return next
    }, { replace: true })
  const split = useMemo(() => timeByKind(trace.steps), [trace.steps])
  const tokens = useMemo(() => tokenSeries(trace.steps), [trace.steps])
  const slowest = useMemo(
    () => trace.steps.reduce<TraceStep | null>((m, s) => ((s.durationMs ?? 0) > (m?.durationMs ?? 0) ? s : m), null),
    [trace.steps],
  )

  return (
    <div className="space-y-5">
      <Link to="/app/runs" className="sn-back">
        <ArrowLeft className="w-4 h-4" aria-hidden /> All runs
      </Link>

      {error ? (
        <Notice tone="error">
          Could not load this run: {error}
        </Notice>
      ) : null}

      {session ? (
        <>
          <header className="flex flex-wrap items-end justify-between gap-3">
            <div>
              <h1 className="sn-page-title">{session.agent}</h1>
              <p className="sn-page-sub">
                {displayStatus(session)}
                {live ? ' · updating live' : ''} · {formatDuration(runDurationMs(session))}
                {session.user_id ? ` · ${session.user_id}` : ''}
              </p>
              {session.rerun_of ? (
                <p className="sn-hint">
                  Started again from <Link className="auth-link" to={rerunLink(session.rerun_of)}>run {shortId(session.rerun_of)}</Link>.
                  A new run: it did not inherit that run’s memory or files.
                </p>
              ) : null}
            </div>
            <Link to={familyLink(session.id)} className="auth-link">Run family</Link>
            {user?.role === "admin" && <Link className="auth-link" to={"/app/artifact-review?" + new URLSearchParams({run:session.id})}>Run artifacts</Link>}
            <Link to={auditLink(session.id)} className="auth-link">Open run audit</Link>
            <Link to={`/app/merion/${session.id}`} className="zf-btn zf-btn-primary">
              Open live view
            </Link>
          </header>

          {startFacts(session) && <p className="sn-hint">{startFacts(session)}</p>}
          {session.error ? (
            <Notice tone="error">
              {session.error}
            </Notice>
          ) : null}

          <div className="sn-stats">
            <div className="sn-stat">
              <span className="sn-stat-label">Steps</span>
              <span className="sn-stat-value">{trace.totals.steps}</span>
              <span className="sn-stat-note">{trace.totals.waiting} waiting</span>
            </div>
            <div className="sn-stat">
              <span className="sn-stat-label">Model calls</span>
              <span className="sn-stat-value">{trace.totals.modelCalls}</span>
              <span className="sn-stat-note">{trace.totals.tokens.toLocaleString()} tokens</span>
            </div>
            <div className="sn-stat">
              <span className="sn-stat-label">Problems</span>
              <span className="sn-stat-value" data-bad={trace.totals.failed + trace.totals.denied > 0 || undefined}>
                {trace.totals.failed + trace.totals.denied}
              </span>
              <span className="sn-stat-note">
                {trace.totals.failed} failed · {trace.totals.denied} denied
              </span>
            </div>
            <div className="sn-stat">
              <span className="sn-stat-label">Slowest step</span>
              <span className="sn-stat-value">{slowest?.durationMs ? formatDuration(slowest.durationMs) : '–'}</span>
              <span className="sn-stat-note">{slowest ? slowest.action : 'no timings yet'}</span>
            </div>
          </div>

          {split.length > 0 || tokens.length > 0 ? (
            <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
              {split.length > 0 ? (
                <section className="glass-panel p-6" aria-labelledby="rd-time">
                  <h2 className="sn-section" id="rd-time">Where the time went</h2>
                  <TimeSplit parts={split} />
                </section>
              ) : null}
              {tokens.length > 0 ? (
                <section className="glass-panel p-6" aria-labelledby="rd-tok">
                  <h2 className="sn-section" id="rd-tok">Tokens per model call</h2>
                  <TokenBars points={tokens} />
                </section>
              ) : null}
            </div>
          ) : null}

          <section className="glass-panel p-6">
            <h2 className="sn-section">Timeline</h2>
            {trace.steps.length > 0 ? (
              <div className="sn-filters mb-3">
                <Segmented
                  label="Show steps"
                  value={show}
                  onChange={(v: StepShow) => setFilter({ show: v === 'all' ? '' : v })}
                  options={[{ value: 'all', label: 'All' }, { value: 'problems', label: 'Problems' }, { value: 'waiting', label: 'Waiting' }]}
                />
                <select className="sn-select" value={kind} onChange={(e) => setFilter({ kind: e.target.value })} aria-label="Step kind">
                  <option value="">All kinds</option>
                  {(kind && !kinds.includes(kind) ? [...kinds, kind] : kinds).map((k) => (
                    <option key={k} value={k}>{KIND_LABEL[k]}</option>
                  ))}
                </select>
                <label className="sn-search">
                  <Search className="w-4 h-4" aria-hidden />
                  <input
                    type="search"
                    value={query}
                    onChange={(e) => setFilter({ find: e.target.value })}
                    placeholder="Search steps…"
                    aria-label="Search steps"
                  />
                </label>
                {filtered ? (
                  <>
                    <span className="sn-hint" role="status">{shown.length} of {trace.steps.length} steps</span>
                    <button type="button" className="zf-btn zf-btn-ghost zf-btn-sm" onClick={() => setFilter({ show: '', kind: '', find: '' })}>
                      Clear
                    </button>
                  </>
                ) : null}
              </div>
            ) : null}
            {trace.steps.length === 0 ? (
              <p className="sn-empty">No steps recorded yet.</p>
            ) : shown.length === 0 ? (
              <p className="sn-empty">No steps match these filters.</p>
            ) : (
              <ol className="sn-trace" aria-label="Run steps">
                {shown.map((s) => (
                  <li key={s.key} className="sn-trace-row" data-outcome={s.outcome}>
                    <span className="sn-trace-kind">
                      {(() => {
                        const Icon = KIND_ICON[s.kind]
                        return <Icon className="w-3.5 h-3.5" aria-hidden />
                      })()}
                      {KIND_LABEL[s.kind]}
                    </span>
                    <span className="sn-trace-name">
                      <strong>{s.action}</strong>
                      <span>
                        {[s.model, s.host, s.promptTokens !== undefined ? `${(s.promptTokens + (s.completionTokens ?? 0)).toLocaleString()} tokens` : '']
                          .filter(Boolean)
                          .join(' · ') || s.subject || ''}
                      </span>
                    </span>
                    <span className="sn-trace-track" aria-hidden>
                      <span
                        className="sn-trace-bar"
                        style={{ left: `${bars.get(s.key)?.left ?? 0}%`, width: `${bars.get(s.key)?.width ?? 1}%` }}
                      />
                    </span>
                    <span className="sn-trace-time">
                      {s.durationMs !== undefined ? formatDuration(s.durationMs) : '…'}
                      <span className="sn-trace-outcome">{s.outcome === 'ok' ? 'done' : s.outcome}</span>
                    </span>
                  </li>
                ))}
              </ol>
            )}
            {chainOk === false ? (
              <p className="sn-note mt-4" role="alert">
                The audit chain for this run does not verify. Treat this timeline as unreliable and check the Audit trail.
              </p>
            ) : null}
          </section>

          {session.status === 'running' && user?.role !== 'viewer' ? <RunTerminal key={session.id} sessionId={session.id} /> : null}

          {canSpawn(user?.role === 'admin', session.status, session.agent, live) ? <EphemeralPanel key={session.id} session={session} /> : null}

          {!live ? <RerunPanel key={session.id} session={session} /> : null}

          {!live ? <RunFeedback sessionId={session.id} agent={session.agent} status={session.status} admin={user?.role === 'admin'} /> : null}
        </>
      ) : !error ? (
        <p className="sn-empty">Loading…</p>
      ) : null}
    </div>
  )
}
