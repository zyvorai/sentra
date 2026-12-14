// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { useCallback, useEffect, useMemo, useState } from 'react'
import { useSearchParams } from 'react-router'
import { conversationList } from '../lib/conversationScan'
import Transcript from './Transcript'
import { Search, Trash2 } from 'lucide-react'
import { deleteThread, listThreads, type Thread } from '../api/agentGateway'
import { useToastContext } from '../contexts/ToastContext'
import { ago } from '../lib/agentOverview'
import { threadTitle } from '../lib/threads'
import { formatUserError } from '../utils/apiError'
import { toastFailure } from '../utils/toastError'
import { Notice } from '../components/ui'

/** Conversations people have had with agents. Pick one to read it; the run behind a message is one click away. */
export default function Threads() {
  const toast = useToastContext()
  const [threads, setThreads] = useState<Thread[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [params,setParams] = useSearchParams()
  const openId = params.get('thread')
  const [agent,select] = useState('')
  const [mode,restrict] = useState('')
  const [order,sort] = useState('recent')
  const [deleting, setDeleting] = useState(false)
  const [confirmId, setConfirmId] = useState<string | null>(null)

  const load = useCallback(async () => {
    try {
      setThreads((await listThreads()).items)
      setError(null)
    } catch (e) {
      setError(formatUserError(e))
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const rows = useMemo(() => conversationList(threads ?? [],query,agent,mode,order), [threads,query,agent,mode,order])
  const open = threads?.find((t) => t.id === openId) ?? null

  const remove = async (id: string) => {
    if (confirmId !== id) {
      setConfirmId(id)
      return
    }
    if (deleting) return
    setDeleting(true)
    try {
      await deleteThread(id)
      setConfirmId(null)
      setThreads(current => current?.filter(t => t.id !== id) ?? null)
      if (openId === id) setParams({}, {replace:true})
      await load()
    } catch (e) {
      toastFailure(toast, 'Could not delete the conversation', e)
    } finally {
      setDeleting(false)
      setConfirmId(null)
    }
  }

  return (
    <div className="space-y-5">
      <header>
        <h1 className="sn-page-title">Conversations</h1>
        <p className="sn-page-sub">Chats people have had with agents. Open one to read it.</p>
      </header>

      <label className="sn-search">
        <Search className="w-4 h-4" aria-hidden />
        <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search title, agent, owner…" aria-label="Search conversations" />
      </label>

      <div className="tx-row">
        <select aria-label="Conversation agent" className="sn-input" value={agent} onChange={e => select(e.target.value)}>
          <option value="">All agents</option>
          {[...new Set(threads?.map(t => t.agent).filter(Boolean))].sort().map(a => <option key={a}>{a}</option>)}
        </select>
        <select aria-label="Conversation filter" className="sn-input" value={mode} onChange={e => restrict(e.target.value)}>
          <option value="">All conversations</option><option value="serving">Current run linked</option>
          <option value="long">More than 100 messages</option><option value="empty">Empty</option>
        </select>
        <select aria-label="Conversation order" className="sn-input" value={order} onChange={e => sort(e.target.value)}>
          <option value="recent">Recent activity</option><option value="size">Most messages</option>
        </select>
        <button className="zf-btn" onClick={() => {setQuery('');select('');restrict('');sort('recent')}}>Clear filters</button>
      </div>
      {open && !rows.includes(open) && <p>The open conversation is outside the list filters.</p>}
      {openId && threads && !open && <p role="alert">This conversation is unavailable.</p>}
      {error ? <Notice tone="error">Could not load conversations: {error}</Notice> : null}

      <div className="sn-threads">
        <section className="glass-panel sn-table-wrap" aria-label="Conversations">
          {threads === null ? <p className="sn-empty p-6">Loading…</p> : null}
          {threads && rows.length === 0 ? <p className="sn-empty p-6">{threads.length === 0 ? 'No conversations yet.' : 'No conversations match.'}</p> : null}
          <ul className="sn-thread-list">
            {rows.map((t) => (
              <li key={t.id} data-open={t.id === openId || undefined}>
                <button type="button" className="sn-thread-pick" aria-pressed={t.id === openId} disabled={deleting} onClick={() => { setParams({thread:t.id}); setConfirmId(null) }}>
                  <span className="sn-thread-title">{threadTitle(t)}</span>
                  <span className="sn-row-meta">
                    {t.agent ?? 'agent'} · {t.user_id}
                    {t.message_count !== undefined ? ` · ${t.message_count} message${t.message_count === 1 ? '' : 's'}` : ''}
                    {t.updated_at ? ` · ${ago(t.updated_at)}` : ''}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </section>

        <section className="glass-panel p-6" aria-label="Transcript">
          {!open ? (
            <p className="sn-empty">Pick a conversation to read it.</p>
          ) : (
            <>
              <div className="sn-goal-head">
                <h2 className="sn-section">{threadTitle(open)}</h2>
                <button type="button" className="zf-btn zf-btn-ghost zf-btn-sm" disabled={deleting} onClick={() => void remove(open.id)}>
                  <Trash2 className="w-4 h-4" aria-hidden /> {confirmId === open.id ? 'Delete for good' : 'Delete'}
                </button>
              </div>
              {confirmId === open.id && <div className="tx-row">
                <p role="alert">Deleting removes the entire conversation, including messages on other pages.</p>
                <button className="zf-btn" disabled={deleting} onClick={() => setConfirmId(null)}>Cancel deletion</button>
              </div>}
              <Transcript key={open.id} thread={open} />
            </>
          )}
        </section>
      </div>
    </div>
  )
}
