// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import type { AgentRecord, ApprovalItem, SessionView } from '../api/agents'
import { displayStatus } from './runStatus'

export const TERMINAL = ['completed', 'failed', 'cancelled', 'expired']
const FAILED = ['failed', 'expired']

export interface AgentOverview {
  agents: number
  /** Runs that are not finished. */
  active: number
  /** Approvals waiting on a person. */
  pendingApprovals: number
  /** Runs that failed in the last 24 hours. */
  failedToday: number
  /** Runs that finished fine in the last 24 hours. */
  completedToday: number
  /** Share of today's finished runs that succeeded, 0..100, or null when nothing finished. */
  successRate: number | null
  /** Newest first. */
  recent: SessionView[]
}

function ts(s: string): number {
  const t = Date.parse(s)
  return Number.isNaN(t) ? 0 : t
}

export function summarizeAgents(
  agents: AgentRecord[],
  sessions: SessionView[],
  approvals: ApprovalItem[],
  now: number = Date.now(),
): AgentOverview {
  const dayAgo = now - 24 * 3600 * 1000
  const finishedToday = sessions.filter((s) => TERMINAL.includes(s.status) && ts(s.updated_at) >= dayAgo)
  const failedToday = finishedToday.filter((s) => FAILED.includes(s.status)).length
  const completedToday = finishedToday.filter((s) => s.status === 'completed').length
  const ended = failedToday + completedToday
  return {
    agents: agents.length,
    active: sessions.filter((s) => !TERMINAL.includes(s.status)).length,
    pendingApprovals: approvals.filter((a) => a.status === 'pending').length,
    failedToday,
    completedToday,
    successRate: ended === 0 ? null : Math.round((completedToday / ended) * 100),
    recent: [...sessions].sort((a, b) => ts(b.created_at) - ts(a.created_at)).slice(0, 8),
  }
}

/** Short "3m ago" style label for a timestamp. */
export function ago(iso: string, now: number = Date.now()): string {
  const secs = Math.max(0, Math.round((now - ts(iso)) / 1000))
  if (secs < 60) return `${secs}s ago`
  if (secs < 3600) return `${Math.floor(secs / 60)}m ago`
  if (secs < 86400) return `${Math.floor(secs / 3600)}h ago`
  return `${Math.floor(secs / 86400)}d ago`
}

export interface AgentPulse {
  /** Runs still going, newest first. */
  active: SessionView[]
  /** Approvals waiting on a person, oldest first (the one that has waited longest). */
  pending: ApprovalItem[]
}

/** What is happening right now, for the navigation bar. */
export function pulseOf(sessions: SessionView[], approvals: ApprovalItem[]): AgentPulse {
  return {
    active: sessions.filter((s) => !TERMINAL.includes(s.status)).sort((a, b) => ts(b.created_at) - ts(a.created_at)),
    pending: approvals.filter((a) => a.status === 'pending').sort((a, b) => ts(a.created_at) - ts(b.created_at)),
  }
}

export interface DayBucket {
  /** Local midnight that starts the day, in ms. */
  start: number
  /** Short weekday, for the axis. */
  label: string
  completed: number
  failed: number
  /** Everything else that started that day: still running, waiting, cancelled. */
  other: number
}

/** Runs started on each of the last `days` local days, oldest first, split by how they ended. Today is the last bucket. */
export function runsPerDay(sessions: SessionView[], days = 7, now: number = Date.now()): DayBucket[] {
  const today = new Date(now)
  today.setHours(0, 0, 0, 0)
  const buckets: DayBucket[] = []
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(today)
    d.setDate(d.getDate() - i)
    buckets.push({ start: d.getTime(), label: d.toLocaleDateString('en', { weekday: 'short' }), completed: 0, failed: 0, other: 0 })
  }
  for (const s of sessions) {
    const t = ts(s.created_at)
    const idx = buckets.findIndex((b, i) => t >= b.start && (i === buckets.length - 1 || t < buckets[i + 1].start))
    if (idx < 0) continue
    if (s.status === 'completed') buckets[idx].completed++
    else if (FAILED.includes(s.status)) buckets[idx].failed++
    else buckets[idx].other++
  }
  return buckets
}

export interface Outcomes {
  completed: number
  failed: number
  stopped: number
  waiting: number
  running: number
}

/** How the runs started in the last `days` days stand now. A paused run counts as waiting, not running. */
export function outcomesOf(sessions: SessionView[], days = 7, now: number = Date.now()): Outcomes {
  const since = now - days * 86400 * 1000
  const out: Outcomes = { completed: 0, failed: 0, stopped: 0, waiting: 0, running: 0 }
  for (const s of sessions) {
    if (ts(s.created_at) < since) continue
    if (s.status === 'completed') out.completed++
    else if (FAILED.includes(s.status)) out.failed++
    else if (s.status === 'cancelled') out.stopped++
    else if (displayStatus(s) === 'waiting') out.waiting++
    else out.running++
  }
  return out
}

export interface ApprovalAges {
  /** Waiting under 15 minutes. */
  fresh: number
  /** Waiting 15 minutes to under an hour. */
  aging: number
  /** Waiting an hour or more (the Approvals page calls this overdue). */
  overdue: number
}

export function approvalAges(approvals: ApprovalItem[], now: number = Date.now()): ApprovalAges {
  const out: ApprovalAges = { fresh: 0, aging: 0, overdue: 0 }
  for (const a of approvals) {
    if (a.status !== 'pending') continue
    const mins = (now - ts(a.created_at)) / 60000
    if (mins >= 60) out.overdue++
    else if (mins >= 15) out.aging++
    else out.fresh++
  }
  return out
}

export type DotOutcome = 'ok' | 'failed' | 'live' | 'stopped'

export interface AgentHistory {
  /** Oldest first, at most `n` of the agent's latest runs. */
  dots: DotOutcome[]
  completed: number
  failed: number
}

/** The latest runs of every agent, as outcomes, for a reliability glance next to its name. */
export function agentHistories(sessions: SessionView[], n = 8): Map<string, AgentHistory> {
  const by = new Map<string, SessionView[]>()
  for (const s of sessions) by.set(s.agent, [...(by.get(s.agent) ?? []), s])
  const out = new Map<string, AgentHistory>()
  for (const [agent, list] of by) {
    const latest = list.sort((a, b) => ts(b.created_at) - ts(a.created_at)).slice(0, n).reverse()
    const dots = latest.map((s): DotOutcome =>
      s.status === 'completed' ? 'ok' : FAILED.includes(s.status) ? 'failed' : s.status === 'cancelled' ? 'stopped' : 'live',
    )
    out.set(agent, { dots, completed: dots.filter((d) => d === 'ok').length, failed: dots.filter((d) => d === 'failed').length })
  }
  return out
}
