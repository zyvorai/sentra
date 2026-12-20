// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import type { Goal, KnowledgeSummary, Thread } from '../api/agentGateway'
import type { ApprovalItem, SessionView } from '../api/agents'
import { goalPhase, PHASE_LABEL } from './goals'
import { threadTitle } from './threads'

export type Sources = {
  threads: Thread[]
  goals: Goal[]
  approvals: ApprovalItem[]
  notes: KnowledgeSummary[]
  sessions: SessionView[]
}
export const labels = { approval: 'Approvals', goal: 'Goals', conversation: 'Conversations', note: 'Notes' }
export type Kind = keyof typeof labels
type Detail =
  | { kind: 'approval'; item: ApprovalItem }
  | { kind: 'goal'; item: Goal }
  | { kind: 'conversation'; item: Thread }
  | { kind: 'note'; item: KnowledgeSummary }
export type Row = Detail & {
  key: string; title: string; agent: string; status: string; updated: number
  attention: boolean; sessions: string[]
}

export function workspaceRows(data: Sources) {
  const rows: Row[] = []
  const time = (s?: string) => Date.parse(s ?? '') || 0
  const runs = new Map(data.sessions.map(s => [s.id, s]))
  for (const a of data.approvals) {
    if (a.status !== 'pending') continue
    rows.push({ kind: 'approval', key: 'a:' + a.id, item: a, title: a.subject || a.kind,
      agent: runs.get(a.session_id)?.agent ?? '', status: 'Pending', updated: time(a.created_at),
      attention: true, sessions: [a.session_id] })
  }
  for (const g of data.goals) {
    const phase = goalPhase(g)
    const ids = [g.session_id, g.planning_session_id, ...g.plan.map(s => s.session_id)]
    rows.push({ kind: 'goal', key: 'g:' + g.id, item: g, title: g.title, agent: g.agent,
      status: PHASE_LABEL[phase], updated: time(g.updated_at ?? g.created_at),
      attention: ['blocked', 'needs-plan', 'plan-review'].includes(phase),
      sessions: [...new Set(ids.filter((id): id is string => !!id))] })
  }
  for (const t of data.threads) {
    const session = t.session_id && runs.get(t.session_id)
    const linked = session && session.user_id === t.user_id && session.agent === t.agent
    rows.push({ kind: 'conversation', key: 't:' + t.id, item: t, title: threadTitle(t), agent: t.agent ?? '',
      status: linked ? session.waiting ? 'Waiting' : session.status : 'Conversation',
      updated: time(t.updated_at ?? t.created_at), attention: !!(linked && session.waiting),
      sessions: linked ? [session.id] : [] })
  }
  for (const n of data.notes) {
    rows.push({ kind: 'note', key: 'n:' + n.title, item: n, title: n.title, agent: '',
      status: n.tags.join(' · ') || 'Personal note', updated: time(n.updated_at), attention: false, sessions: [] })
  }
  return rows.sort((a,b) => Number(b.attention) - Number(a.attention) || b.updated - a.updated || a.key.localeCompare(b.key))
}

export function filterRows(rows: Row[], kind: string, agent: string, query: string, attention: boolean) {
  const needle = query.trim().toLowerCase()
  return rows.filter(r => (!kind || r.kind === kind) && (!agent || r.agent === agent) &&
    (!attention || r.attention) && [r.title, r.agent, r.status].some(s => s.toLowerCase().includes(needle)))
}

export function relatedRows(rows: Row[], current: Row) {
  const ids = new Set(current.sessions.filter(Boolean))
  return rows.filter(r => r.key !== current.key && r.sessions.some(id => ids.has(id)))
}

export function canSteer(thread: Thread, run: SessionView | undefined, approvals: ApprovalItem[]) {
  return !!run && !!thread.session_id && run.id === thread.session_id && !!thread.user_id &&
    thread.user_id === run.user_id && !!thread.agent && thread.agent === run.agent &&
    run.status === 'running' && !run.waiting &&
    !approvals.some(a => a.session_id === run.id && a.status === 'pending')
}

export function reviewedInstruction(original: Thread, fresh: Thread | undefined, run: SessionView,
  approvals: ApprovalItem[], text: string) {
  const instruction = text.trim()
  if (!fresh || original.id !== fresh.id || original.user_id !== fresh.user_id ||
      original.agent !== fresh.agent || original.session_id !== fresh.session_id ||
      !canSteer(fresh, run, approvals) || !instruction || new TextEncoder().encode(instruction).length > 4096) {
    throw Error('Review the current conversation and run before sending.')
  }
  return { message: { instruction } }
}
