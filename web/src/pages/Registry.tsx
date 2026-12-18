// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { useCallback, useEffect, useMemo, useState } from 'react'
import { controlSummary } from '../lib/deploymentControls'
import { computeLabel } from '../lib/deploymentPlan'
import { Link, useNavigate } from 'react-router'
import { AlertTriangle, History, Play, Plus } from 'lucide-react'
import ConfigureRun, { useSessionStart } from './agents/RunOptions'
import { listAgents, listSessions, type AgentRecord, type SessionView } from '../api/agents'
import { useAuth } from '../contexts/AuthContext'
import { useToastContext } from '../contexts/ToastContext'
import { ago } from '../lib/agentOverview'
import { buildRegistry, REACH_LABEL, reachSummary } from '../lib/registry'
import { formatUserError } from '../utils/apiError'
import { toastFailure } from '../utils/toastError'
import DeployAgentModal from './agents/DeployAgentModal'
import VersionHistory from './registry/VersionHistory'
import { Notice } from '../components/ui'

export default function Registry() {
  const toast = useToastContext()
  const navigate = useNavigate()
  const { user } = useAuth()
  const [agents, setAgents] = useState<AgentRecord[]>([])
  const [sessions, setSessions] = useState<SessionView[]>([])
  const [error, setError] = useState<string | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [deploying, setDeploying] = useState(false)
  const [configured, configure] = useState<string | null>(null)
  const quick = useSessionStart()
  const [starting, setStarting] = useState<string | null>(null)
  const [history, setHistory] = useState<string | null>(null)
  const isAdmin = user?.role === 'admin'
  const canDeploy = isAdmin || user?.role === 'user'

  const load = useCallback(async () => {
    const [a, s] = await Promise.allSettled([listAgents(), listSessions()])
    if (a.status === 'fulfilled') setAgents(a.value.items ?? [])
    if (s.status === 'fulfilled') setSessions(s.value.items ?? [])
    setError(a.status === 'rejected' ? formatUserError(a.reason) : null)
    setLoaded(true)
  }, [])

  useEffect(() => {
    void load()
    const t = setInterval(() => void load(), 10000)
    return () => clearInterval(t)
  }, [load])

  const entries = useMemo(() => buildRegistry(agents, sessions), [agents, sessions])

  const start = async (agent: AgentRecord) => {
    const name = agent.name
    if (configured === name || (isAdmin && agent.manifest.home_volume?.per_user)) {
      configure(name)
      return
    }
    setStarting(name)
    try {
      const session = await quick.start(agent)
      toast.success('Run started')
      navigate(`/app/runs/${session.id}`)
    } catch (e) {
      toastFailure(toast, 'Could not start the run', e)
    } finally {
      setStarting(null)
    }
  }

  return (
    <div className="space-y-5">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="sn-page-title">Registry</h1>
          {isAdmin && (
            <nav className="flex flex-wrap gap-x-4 gap-y-1" aria-label="Agent administration">
              <Link className="auth-link" to="/app/agents/pools">Agent warm pools</Link>
              <Link className="auth-link" to="/app/agents/alerts">Alerts</Link>
              <Link className="auth-link" to="/app/agents/remotes">A2A remotes</Link>
              <Link className="auth-link" to="/app/agents/email">Email triggers</Link>
            </nav>
          )}
          <p className="sn-page-sub">Deployed agents, what each can reach, and how every version has actually performed.</p>
        </div>
        {canDeploy ? (
          <button type="button" className="zf-btn zf-btn-primary" onClick={() => setDeploying(true)}>
            <Plus className="w-4 h-4" aria-hidden /> Deploy agent
          </button>
        ) : null}
      </header>

      {error ? (
        <Notice tone="error">
          Could not load agents: {error}
        </Notice>
      ) : null}

      {entries.length === 0 ? (
        <p className="sn-empty">{loaded ? 'No agents are deployed yet.' : 'Loading…'}</p>
      ) : (
        <ul className="sn-cards">
          {entries.map((e) => {
            const m = e.agent.manifest
            return (
              <li key={e.agent.name} className="glass-panel sn-card">
                <div className="sn-card-head">
                  <div>
                    <h2 className="sn-card-title">{e.agent.name}</h2>
                    <p className="sn-card-sub">
                      {m?.template ?? 'custom'}
                    </p>
                    <p className="sn-card-sub">{m?.owner ? `Owner: ${m.owner}` : 'No owner set'}</p>
                    {m && <p className="sn-card-sub">{computeLabel(m)}</p>}
                    {m?.skills?.length ? <p className="sn-card-sub [overflow-wrap:anywhere]">Skills · {m.skills.join(", ")}</p> : null}
                  </div>
                  <span className={`sn-tier sn-tier-${e.reach.tier}`}>{REACH_LABEL[e.reach.tier]}</span>
                </div>

                <p className="sn-card-reach">Can reach: {reachSummary(e.reach)}</p>

                {m && controlSummary(m) && <p className="sn-card-sub">{controlSummary(m)}</p>}
                {e.regression ? (
                  <p className="sn-card-warn" role="alert">
                    <AlertTriangle className="w-4 h-4" aria-hidden />
                    Version {e.regression.to.slice(0, 8)} succeeds {e.regression.drop} points less often than{' '}
                    {e.regression.from.slice(0, 8)}.
                  </p>
                ) : null}

                <dl className="sn-card-stats">
                  <div>
                    <dt>Runs</dt>
                    <dd>{e.runs}</dd>
                  </div>
                  <div>
                    <dt>Success</dt>
                    <dd>{e.successRate === null ? '–' : `${e.successRate}%`}</dd>
                  </div>
                  <div>
                    <dt>Last run</dt>
                    <dd>{e.lastRunAt ? ago(e.lastRunAt) : 'never'}</dd>
                  </div>
                </dl>

                <ul className="sn-versions" aria-label="Versions">
                  {e.versions.slice(0, 4).map((v) => (
                    <li key={v.version} data-current={v.current || undefined}>
                      <code>{v.version.slice(0, 8)}</code>
                      <span>{v.current ? 'deployed' : 'earlier'}</span>
                      <span>{v.runs} run{v.runs === 1 ? '' : 's'}</span>
                      <span className="sn-version-rate">{v.successRate === null ? '–' : `${v.successRate}%`}</span>
                    </li>
                  ))}
                </ul>

                <div className="sn-card-actions flex-wrap">
                  {canDeploy ? (
                    <button
                      type="button"
                      className="zf-btn zf-btn-primary zf-btn-sm"
                      disabled={!!starting || configured === e.agent.name}
                      onClick={() => void start(e.agent)}
                    >
                      <Play className="w-3.5 h-3.5" aria-hidden /> Run
                    </button>
                  ) : null}
                  {canDeploy && !(isAdmin && m?.home_volume?.per_user) && (
                    <button className="zf-btn zf-btn-ghost zf-btn-sm" disabled={!!starting || configured === e.agent.name}
                      onClick={() => configure(e.agent.name)}>Run options</button>
                  )}
                  <Link to="/app/runs" className="zf-btn zf-btn-ghost zf-btn-sm">
                    All runs
                  </Link>
                  {isAdmin ? (
                    <button
                      type="button"
                      className="zf-btn zf-btn-ghost zf-btn-sm"
                      aria-expanded={history === e.agent.name}
                      onClick={() => setHistory(history === e.agent.name ? null : e.agent.name)}
                    >
                      <History className="w-3.5 h-3.5" aria-hidden /> Versions
                    </button>
                  ) : null}
                </div>
                {canDeploy && configured === e.agent.name && (
                  <ConfigureRun agent={e.agent} sessions={sessions} close={() => configure(null)} />
                )}
                {isAdmin && history === e.agent.name ? <VersionHistory entry={e} onChanged={() => void load()} /> : null}
              </li>
            )
          })}
        </ul>
      )}

      <DeployAgentModal
        open={deploying}
        onClose={() => setDeploying(false)}
        onDeployed={() => {
          setDeploying(false)
          void load()
        }}
      />
    </div>
  )
}
