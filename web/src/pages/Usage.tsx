// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { useEffect, useMemo, useState } from 'react'
import { getModelBudgets, getModelUsage, getUsage, type ModelBudgets, type UsageView } from '../api/agentGateway'
import { BatchPlanner, BudgetCaps, ModelReview } from './UsagePlanning'
import { usageGauges } from '../lib/governance'
import { useAuth } from '../contexts/AuthContext'
import { formatUserError } from '../utils/apiError'
import { Notice } from '../components/ui'

export default function Usage() {
  const { user } = useAuth()
  return <UsageDashboard key={JSON.stringify([user?.tenant, user?.id, user?.role])} isAdmin={user?.role === 'admin'} />
}

function UsageDashboard({ isAdmin }: { isAdmin: boolean }) {
  const [usage, setUsage] = useState<UsageView | null>(null)
  const [spend, setSpend] = useState<{ raw: Record<string, unknown>; fetchedAt: string } | null>(null)
  const [caps, setCaps] = useState<ModelBudgets | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [modelError, setModelError] = useState<string | null>(null)

  useEffect(() => {
    let active = true
    let timer: ReturnType<typeof setTimeout>
    async function load() {
      const since = new Date(Date.now() - 24 * 3600 * 1000).toISOString()
      const personal = getUsage(since).then(value => {
        if (!active) return
        setUsage(value)
        setError(null)
      }).catch(e => {
        if (!active) return
        setUsage(null)
        setError(formatUserError(e))
      })
      const models = isAdmin && getModelUsage().then(raw => {
        if (!active) return
        setSpend({ raw, fetchedAt: new Date().toISOString() })
        setModelError(null)
      }).catch(e => {
        if (!active) return
        setSpend(null)
        setModelError(formatUserError(e))
      })
      const budgets = isAdmin && getModelBudgets().then(value => {
        if (active) setCaps(value)
      }).catch(() => {
        if (active) setCaps(null)
      })
      await Promise.all([personal, models, budgets])
      if (active) timer = setTimeout(load, 15000)
    }
    void load()
    return () => { active = false; clearTimeout(timer) }
  }, [isAdmin])

  const gauges = useMemo(() => (usage ? usageGauges(usage) : []), [usage])
  return (
    <div className="space-y-5">
      <header>
        <h1 className="sn-page-title">Usage and budgets</h1>
        <p className="sn-page-sub">What you have used against the limits set for you.</p>
      </header>

      {error ? (
        <Notice tone="error">
          Could not load usage: {error}
        </Notice>
      ) : null}

      <div className="sn-stats">
        {gauges.map((g) => (
          <div key={g.key} className="sn-stat">
            <span className="sn-stat-label">{g.label}</span>
            <span className="sn-stat-value" data-bad={g.tone === 'bad' || undefined}>
              {g.used.toLocaleString()}
              {g.max !== null ? <span className="sn-of"> / {g.max.toLocaleString()}</span> : null}
            </span>
            <div
              className="sn-gauge"
              data-tone={g.tone}
              role="progressbar"
              aria-label={g.label}
              aria-valuemin={0}
              aria-valuemax={g.max ?? undefined}
              aria-valuenow={g.max === null ? undefined : Math.min(g.used, g.max)}
            >
              <span style={{ width: `${Math.round((g.fraction ?? 0) * 100)}%` }} />
            </div>
            <span className="sn-stat-note">
              {g.max === null ? 'No limit set' : g.tone === 'bad' ? 'Limit reached' : g.tone === 'warn' ? 'Close to the limit' : 'Within the limit'}
            </span>
          </div>
        ))}
      </div>

      {usage && <BatchPlanner view={usage} />}
      {isAdmin && modelError && <Notice tone="error">Could not load model activity. {modelError}</Notice>}
      {isAdmin && caps?.configured && <BudgetCaps view={caps} />}
      {isAdmin && spend && <ModelReview {...spend} />}
    </div>
  )
}
