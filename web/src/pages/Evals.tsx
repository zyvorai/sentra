// Copyright 2027 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { useCallback, useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router'
import { AlertTriangle, Check, Play, Plus, Trash2, X } from 'lucide-react'
import { listAgents, type AgentRecord } from '../api/agents'
import {
  deleteEval,
  listEvalRuns,
  listEvals,
  runEval,
  setEvalNightly,
  type EvalRun,
  type EvalSet,
} from '../api/agentGateway'
import { useAuth } from '../contexts/AuthContext'
import { useToastContext } from '../contexts/ToastContext'
import { ago } from '../lib/agentOverview'
import { checkLabel, summarizeEval } from '../lib/evals'
import { formatUserError } from '../utils/apiError'
import { toastFailure } from '../utils/toastError'
import { Notice } from '../components/ui'
import CostReview from './evals/CostReview'
import Readiness from './evals/Readiness'
import CompareRuns from './evals/CompareRuns'
import { completedRuns } from '../lib/evalComparison'
import EvalEditor from './evals/EvalEditor'
import SecurityTests from './evals/SecurityTests'
import GatePanel from './evals/GatePanel'
import Trends from './evals/Trends'
import History from './evals/History'

function EvalCard({ set, runs, isAdmin, onChanged, onCopy, onEdit }: { set: EvalSet; runs: EvalRun[]; isAdmin: boolean; onChanged: () => void; onCopy?: () => void; onEdit?: () => void }) {
  const toast = useToastContext()
  const [panel, show] = useState<'review' | 'compare' | 'cost' | 'gate' | 'trends' | 'history' | null>(null)
  const reviewing = panel === 'review'
  const comparing = panel === 'compare'
  const complete = completedRuns(runs.filter(run => run.agent === set.agent))
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const s = useMemo(() => summarizeEval(runs), [runs])
  const running = s.latest?.status === 'running'

  const start = async () => {
    setBusy(true)
    try {
      await runEval(set.id)
      toast.success('Eval started. Each case runs one after another.')
      onChanged()
    } catch (e) {
      toastFailure(toast, 'Could not start the eval', e)
    } finally {
      setBusy(false)
    }
  }
  const toggleNightly = async (on: boolean) => {
    try {
      await setEvalNightly(set.id, on)
      toast.success(on ? 'This eval now runs about every 24 hours.' : 'Nightly runs are off.')
      onChanged()
    } catch (e) {
      toastFailure(toast, 'Could not change the schedule', e)
    }
  }
  const remove = async () => {
    if (!window.confirm(`Delete “${set.name}” and its past runs?`)) return
    try {
      await deleteEval(set.id)
      onChanged()
    } catch (e) {
      toastFailure(toast, 'Could not delete', e)
    }
  }

  return (
    <li className={panel ? "glass-panel sn-card ec-open" : "glass-panel sn-card"}>
      <div className="sn-card-head">
        <div>
          <h2 className="sn-card-title">{set.name}</h2>
          <p className="sn-card-sub">
            {set.agent} · {set.cases.length} case{set.cases.length === 1 ? '' : 's'}{set.gate ? ' · golden set' : ''}
          </p>
        </div>
        <strong className="sn-eval-rate" data-bad={(s.rate !== null && s.rate < 100) || undefined}>
          {running ? 'Running…' : s.rate === null ? 'Not run' : `${s.rate}%`}
        </strong>
      </div>

      {s.regression !== null ? (
        <p className="sn-card-warn" role="alert">
          <AlertTriangle className="w-4 h-4" aria-hidden />
          {s.regression} points lower than on the previous version
          {s.newlyFailing.length ? `. Newly failing: ${s.newlyFailing.join(', ')}.` : '.'}
        </p>
      ) : null}

      {s.latest ? (
        <p className="sn-card-sub">
          Last run {ago(s.latest.started_at)} on version <code>{s.latest.agent_version.slice(0, 8)}</code>
          {running ? ` · ${s.latest.results.length} of ${s.latest.total} cases done` : ''}
        </p>
      ) : null}

      <div className="sn-card-actions">
        <button type="button" className="zf-btn zf-btn-primary zf-btn-sm" disabled={busy || running} onClick={() => void start()}>
          <Play className="w-3.5 h-3.5" aria-hidden /> Run
        </button>
        {s.latest ? (
          <button type="button" className="zf-btn zf-btn-ghost zf-btn-sm" aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? 'Hide results' : 'Results'}
          </button>
        ) : null}
        <button type="button" className="zf-btn zf-btn-sm" disabled={!onCopy} onClick={onCopy}>Copy eval</button>
        {isAdmin && <button type="button" className="zf-btn zf-btn-ghost zf-btn-sm" disabled={!onEdit} onClick={onEdit}>Edit cases</button>}
        {isAdmin && <button type="button" className="zf-btn zf-btn-ghost zf-btn-sm" aria-expanded={panel === 'gate'}
          onClick={() => show(panel === 'gate' ? null : 'gate')}>{panel === 'gate' ? 'Close gate' : 'Release gate'}</button>}
        {isAdmin && ((set.revision ?? 1) > 1 || panel === 'history') && <button type="button" className="zf-btn zf-btn-ghost zf-btn-sm" aria-expanded={panel === 'history'}
          onClick={() => show(panel === 'history' ? null : 'history')}>{panel === 'history' ? 'Close earlier cases' : 'Earlier cases'}</button>}
        {runs.length > 0 && <button type="button" className="zf-btn zf-btn-ghost zf-btn-sm" aria-expanded={panel === 'trends'}
          onClick={() => show(panel === 'trends' ? null : 'trends')}>{panel === 'trends' ? 'Close trends' : 'Trends'}</button>}
        {(runs.length > 0 || panel === 'cost') && <button type="button" className="zf-btn zf-btn-ghost zf-btn-sm"
          aria-expanded={panel === 'cost'} onClick={() => show(panel === 'cost' ? null : 'cost')}>
          {panel === 'cost' ? 'Close costs' : 'Plan costs'}
        </button>}
        {(runs.length > 0 || reviewing) && <button type="button" className="zf-btn zf-btn-ghost zf-btn-sm"
          aria-expanded={reviewing} onClick={() => show(reviewing ? null : 'review')}>
          {reviewing ? "Close review" : "Review readiness"}
        </button>}
        {(complete.length >= 2 || comparing) && <button type="button" className="zf-btn zf-btn-ghost zf-btn-sm"
          aria-expanded={comparing} onClick={() => show(comparing ? null : 'compare')}>
          {comparing ? 'Close comparison' : 'Compare runs'}
        </button>}
        {isAdmin ? (
          <label className="sn-card-sub">
            <input type="checkbox" checked={!!set.nightly} onChange={e => void toggleNightly(e.target.checked)} /> Run nightly
          </label>
        ) : null}
        <button type="button" className="zf-btn zf-btn-ghost zf-btn-sm" aria-label={`Delete ${set.name}`} onClick={() => void remove()}>
          <Trash2 className="w-4 h-4" aria-hidden />
        </button>
      </div>

      {panel === 'cost' && <CostReview set={set} runs={runs} />}
      {panel === 'gate' && <GatePanel set={set} onChanged={onChanged} />}
      {panel === 'trends' && <Trends set={set} runs={runs} />}
      {panel === 'history' && <History set={set} onChanged={onChanged} />}
      {reviewing && <Readiness set={set} runs={runs} />}
      {comparing && <CompareRuns runs={complete} />}
      {open && s.latest ? (
        <ul className="sn-eval-results">
          {s.latest.results.map((r) => (
            <li key={r.name} data-passed={r.passed}>
              <div className="sn-eval-case">
                {r.passed ? <Check className="w-4 h-4" aria-label="Passed" /> : <X className="w-4 h-4" aria-label="Failed" />}
                <strong>{r.name}</strong>
                {r.session_id ? (
                  <Link to={`/app/runs/${r.session_id}`} className="auth-link">
                    run
                  </Link>
                ) : null}
              </div>
              {r.error ? <p className="sn-trig-err">{r.error}</p> : null}
              {r.checks
                .filter((c) => !c.passed)
                .map((c, i) => (
                  <p key={i} className="sn-trig-err">
                    {checkLabel(c.check)}: {c.detail}
                  </p>
                ))}
            </li>
          ))}
        </ul>
      ) : null}
    </li>
  )
}

export default function Evals() {
  const { user } = useAuth()
  const isAdmin = user?.role === 'admin'
  const [sets, setSets] = useState<EvalSet[]>([])
  const [runs, setRuns] = useState<EvalRun[]>([])
  const [agents, setAgents] = useState<AgentRecord[]>([])
  const [error, setError] = useState<string | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [draft, setDraft] = useState<EvalSet | null | undefined>(undefined)
  const [updating, setUpdating] = useState(false)
  const [tab, setTab] = useState<'evals' | 'security'>('evals')

  const load = useCallback(async () => {
    if (!isAdmin) return setLoaded(true)
    const [e, r, a] = await Promise.allSettled([listEvals(), listEvalRuns(), listAgents()])
    if (e.status === 'fulfilled') setSets(e.value.items ?? [])
    if (r.status === 'fulfilled') setRuns(r.value.items ?? [])
    if (a.status === 'fulfilled') setAgents(a.value.items ?? [])
    const failed = [e, r].find((x) => x.status === 'rejected') as PromiseRejectedResult | undefined
    setError(failed ? formatUserError(failed.reason) : null)
    setLoaded(true)
  }, [isAdmin])

  useEffect(() => {
    void load()
    const t = setInterval(() => void load(), 5000)
    return () => clearInterval(t)
  }, [load])

  return (
    <div className="space-y-5">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="sn-page-title">Evals</h1>
          <p className="sn-page-sub">Run an agent against known cases and see, version by version, whether it got better or worse.</p>
        </div>
        {isAdmin ? (
          <button type="button" className="zf-btn zf-btn-primary" disabled={draft !== undefined} onClick={() => { setTab('evals'); setUpdating(false); setDraft(null) }}>
            <Plus className="w-4 h-4" aria-hidden /> New eval
          </button>
        ) : null}
      </header>

      {!isAdmin ? (
        <p className="sn-empty">Evals start real runs that spend model budget, so only administrators can use them.</p>
      ) : (
        <>
          <div role="tablist" aria-label="Kind of test" className="sn-filters">
            <button type="button" role="tab" id="tab-evals" aria-selected={tab === 'evals'} aria-controls="panel-evals" className="zf-btn zf-btn-ghost zf-btn-sm" onClick={() => setTab('evals')}>Evals</button>
            <button type="button" role="tab" id="tab-security" aria-selected={tab === 'security'} aria-controls="panel-security" className="zf-btn zf-btn-ghost zf-btn-sm" onClick={() => setTab('security')}>Security tests</button>
          </div>
          {draft !== undefined && <div hidden={tab !== 'evals'}>
            <EvalEditor key={`${draft?.id ?? 'new'}-${updating}`} agents={agents} source={draft} update={updating} close={saved => {
              setDraft(undefined)
              if (saved) void load()
            }} />
          </div>}
          {tab === 'security' ? <div role="tabpanel" id="panel-security" aria-labelledby="tab-security"><SecurityTests /></div> : <div role="tabpanel" id="panel-evals" aria-labelledby="tab-evals" className="space-y-5">
          {error ? (
            <Notice tone="error">
              Could not load evals: {error}
            </Notice>
          ) : null}
          {sets.length === 0 ? (
            <p className="sn-empty">{loaded ? 'No evals yet. Create one to start catching regressions.' : 'Loading…'}</p>
          ) : (
            <ul className="sn-cards eval-cards">
              {sets.map((s) => (
                <EvalCard key={s.id} set={s} runs={runs.filter((r) => r.eval_id === s.id)} isAdmin={isAdmin}
                  onCopy={draft === undefined ? () => { setUpdating(false); setDraft(s); window.requestAnimationFrame(() => document.querySelector('.ea-editor')?.scrollIntoView()) } : undefined}
                  onEdit={draft === undefined ? () => { setUpdating(true); setDraft(s); window.requestAnimationFrame(() => document.querySelector('.ea-editor')?.scrollIntoView()) } : undefined}
                  onChanged={() => void load()} />
              ))}
            </ul>
          )}
          </div>}
        </>
      )}
    </div>
  )
}
