// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { Plus } from 'lucide-react'
import {
  createGoal,
  listGoals,
  type Goal,
} from '../api/agentGateway'
import { useToastContext } from '../contexts/ToastContext'
import { ago } from '../lib/agentOverview'
import { PHASE_LABEL, goalMatches, goalPhase, stepProgress } from '../lib/goals'
import { formatUserError } from '../utils/apiError'
import { toastFailure } from '../utils/toastError'
import { Notice } from '../components/ui'

import { position, queueRows } from '../lib/goalQueue'
import { CurrentStep, QueueFilters, initialQueue } from './GoalQueue'
import GoalBuilder from './GoalBuilder'
import GoalControls from './GoalControls'
import { listAgents } from '../api/agents'

export default function Goals() {
  const toast = useToastContext()
  const [goals, setGoals] = useState<Goal[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [builder, expand] = useState(false)
  const [busy, setBusy] = useState(false)
  const [title, setTitle] = useState('')
  const [agent, setAgent] = useState('')

  const [description, describe] = useState('')
  const [query, search] = useState('')
  const [filter, select] = useState('')
  const [agents, suggest] = useState<string[]>([])
  const generation = useRef(0)
  const [queue, updateQueue] = useState(initialQueue)
  const [now,tick] = useState(Date.now)
  const rows = (goals ?? []).map(g => position(g,now))
  const visible = queueRows(rows.filter(r => goalMatches(r.goal,query,filter)),queue.mode,queue.agent,queue.order)

  const load = useCallback(async () => {
    const request = ++generation.current
    try {
      const response = await listGoals()
      if (request !== generation.current) return
      setGoals(response.items)
      tick(Date.now())
      setError(null)
    } catch (e) {
      if (request === generation.current) setError(formatUserError(e))
    }
  }, [])

  useEffect(() => {
    void listAgents().then(r => suggest(r.items.map(a => a.name))).catch(() => suggest([]))
    void load()
    const timer = setInterval(() => { if (!document.hidden) void load() }, 15000)
    return () => clearInterval(timer)
  }, [load])

  const act = async (label: string, fn: () => Promise<unknown>) => {
    setBusy(true)
    try {
      await fn()
    } catch (e) {
      toastFailure(toast, label, e)
    } finally {
      await load()
      setBusy(false)
    }
  }

  const add = (e: FormEvent) => {
    e.preventDefault()
    if (!title.trim() || !agent.trim()) return
    void act('Could not create the goal', async () => {
      await createGoal({ title: title.trim(), agent: agent.trim(), description: description.trim() })
      describe('')
      search('')
      select('')
      updateQueue(initialQueue)
      setTitle('')
    })
  }

  return (
    <div className="space-y-5">
      <header>
        <h1 className="sn-page-title">Goals</h1>
        <p className="sn-page-sub">Give an agent an outcome. It proposes a plan, you approve it, and it works through the steps.</p>
      </header>

      {error ? <Notice tone="error">Could not load goals: {error}</Notice> : null}

      <form className="glass-panel p-6 sn-goal-form" onSubmit={add}>
        <label>
          <span className="sn-section">What should get done</span>
          <input className="input-field text-sm" disabled={busy} value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Reconcile March invoices" />
        </label>
        <label>
          <span className="sn-section">Agent</span>
          <input className="input-field text-sm" disabled={busy} list="goal-agents" value={agent} onChange={(e) => setAgent(e.target.value)} placeholder="invoice-check" />
        </label>
        <datalist id="goal-agents">{agents.map(a => <option key={a} value={a} />)}</datalist>
        <label className="gc-description">Instructions and success criteria
          <textarea disabled={busy} className="sn-input" rows={2} value={description} onChange={e => describe(e.target.value)} />
        </label>
        <button type="submit" className="zf-btn zf-btn-primary" disabled={busy || !title.trim() || !agent.trim()}>
          <Plus className="w-4 h-4" aria-hidden /> Add goal
        </button>
      </form>

      <button className="zf-btn" aria-expanded={builder} onClick={() => expand(!builder)}>
        {builder ? "Hide plan builder" : "Build a plan"}
      </button>
      <div hidden={!builder}>
        <GoalBuilder goals={goals ?? []} agents={agents} saved={() => { updateQueue(initialQueue); search(""); select(""); void load() }} />
      </div>

      <section className="space-y-3">
        {goals === null ? <p className="sn-empty">Loading…</p> : null}
        {goals?.length === 0 ? <p className="sn-empty">No goals yet.</p> : null}
        {!!goals?.length && <div className="gc-filters">
          <input type="search" className="sn-input" aria-label="Search goals" placeholder="Search goals, agents and steps" value={query} onChange={e => search(e.target.value)} />
          <select className="sn-input" aria-label="Goal phase" value={filter} onChange={e => select(e.target.value)}>
            <option value="">All phases ({goals.length})</option>
            {Object.entries(PHASE_LABEL).map(([key,label]) => <option key={key} value={key}>
              {label} ({goals.filter(g => goalPhase(g) === key).length})
            </option>)}
          </select>
          <button className="zf-btn" disabled={busy} onClick={() => void load()}>Refresh</button>
        </div>}
        {!!goals?.length && <QueueFilters all={rows} visible={visible} options={queue} update={updateQueue} />}
        {!!goals?.length && !visible?.length && <p>No matching goals.</p>}
        {visible.map(row => {
          const g = row.goal
          const phase = goalPhase(g)
          return (
            <article key={g.id} className="glass-panel p-6 sn-goal">
              <div className="sn-goal-head">
                <h2 className="sn-section">{g.title}</h2>
                <span className="sn-row-meta">
                  {g.agent} · {PHASE_LABEL[phase]}
                  {stepProgress(g.plan) ? ` · ${stepProgress(g.plan)}` : ''}
                  {g.updated_at ? ` · ${ago(g.updated_at)}` : ''}
                </span>
              </div>
              <CurrentStep row={row} />
              <GoalControls goal={g} busy={busy} act={act} />
            </article>
          )
        })}
      </section>
    </div>
  )
}
