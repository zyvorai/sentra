// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import SwarmCapture from './SwarmCapture'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router'
import type { SessionView } from '../api/agents'
import { leaderAnswer } from '../api/swarmMonitor'
import DispatchBallots from './DispatchBallots'
import DispatchHistoryPanel from './DispatchHistoryPanel'
import { phase } from '../lib/dispatchHistory'
import SwarmCouncil from './SwarmCouncil'
import SwarmComparison from './SwarmComparison'
import SwarmBuilder from './SwarmBuilder'
import { monitor, swarmSummary, type Conversation } from '../lib/swarmMonitor'

function Answer({ id }: { id: string }) {
  const [answer, show] = useState<string>()
  const [notice, warn] = useState('')
  const [loading, lock] = useState(false)
  const request = useRef<AbortController | null>(null)
  useEffect(() => () => { request.current?.abort(); request.current = null }, [])
  async function read() {
    if (request.current) return
    const controller = new AbortController()
    request.current = controller
    const timeout = setTimeout(() => controller.abort(), 10000)
    lock(true)
    warn('')
    try {
      const text = await leaderAnswer(id, controller.signal)
      if (request.current !== controller) return
      if (text === null) warn('This leader result has no final answer. Check the router trace.')
      else show(text)
    } catch {
      if (request.current === controller) warn('Cannot read the leader result. Open the run to inspect its events.')
    } finally {
      clearTimeout(timeout)
      if (request.current === controller) {
        request.current = null
        lock(false)
      }
    }
  }
  return <div className="space-y-2">
    <button className="zf-btn zf-btn-ghost" disabled={loading} onClick={() => answer ? show(undefined) : read()}>
      {loading ? 'Reading events…' : answer ? 'Hide leader answer' : 'Reveal leader answer'}
    </button>
    {answer && <pre className="whitespace-pre-wrap break-words text-sm">{answer}</pre>}
    {notice && <p role="status">{notice}</p>}
  </div>
}

function Message({ text }: { text: string }) {
  const [visible, reveal] = useState(false)
  return <div>
    <button className="auth-link" onClick={() => reveal(!visible)} aria-expanded={visible}>
      {visible ? 'Hide text' : 'Reveal text'}
    </button>
    {visible && <pre className="whitespace-pre-wrap break-words text-sm">{text}</pre>}
  </div>
}

function Timeline({ swarm }: { swarm: Conversation }) {
  const [agent, filter] = useState('')
  const [round, select] = useState(0)
  const [attention, focus] = useState(false)
  const visible = swarm.rounds.map(([number, batch]) => ({
    number, turns: batch.filter(t => (!attention || swarm.blockers.includes(t)) &&
      (!agent || t.agent === agent || t.messages.some(m => m.from === agent))),
  })).filter(row => row.turns.length && (!round || row.number === round))
  return <div className="space-y-4">
    <div className="glass-panel space-y-3 p-4">
      <h2 className="sn-section">{swarm.runId} · {swarm.status}</h2>
      <p>Leader · {swarm.leader} · {swarm.agents.length} participants · {swarm.turns.length} sessions ·
        {' '}{swarm.count} peer messages · {swarm.blockers.length} turns need attention</p>
      {swarm.warnings.map(warning => <p role="alert" key={warning}>{warning}</p>)}
      {swarm.dispatch && <DispatchHistoryPanel key={swarm.key} history={swarm.dispatch}/>}
      {swarm.dispatch?.verification && <DispatchBallots swarm={swarm}/>}
      {!swarm.hasDispatch && swarm.turns[0].council ? <SwarmCouncil swarm={swarm}/> : swarm.candidate ? <Answer key={swarm.candidate.id} id={swarm.candidate.id}/> :
        <p>No unambiguous final leader turn is available. Check the router for the conversation outcome.</p>}
      <p className="sn-table-sub">The router can stop after a guest finishes. Verify its trace before relying on an answer.</p>
      <details>
        <summary className="cursor-pointer">Delivered routes ({swarm.routes.length})</summary>
        {swarm.routes.map(r => <p key={r.from + ':' + r.to}>{r.from} → {r.to} · {r.count}</p>)}
      </details>
      <a className="zf-btn zf-btn-ghost" download="swarm-counts.json"
        href={'data:application/json;charset=utf-8,' + encodeURIComponent(JSON.stringify(swarmSummary(swarm), null, 2))}>
        Export full conversation counts
      </a>
      <SwarmCapture swarm={swarm}/>
    </div>
    <div className="sn-filters">
      <select className="sn-select" value={agent} aria-label="Participant" onChange={e => filter(e.target.value)}>
        <option value="">All senders and recipients</option>
        {swarm.agents.map(a => <option key={a}>{a}</option>)}
      </select>
      <select className="sn-select" value={round} aria-label="Round" onChange={e => select(Number(e.target.value))}>
        <option value={0}>Every round</option>
        {swarm.rounds.map(([n]) => <option key={n} value={n}>Round {n}</option>)}
      </select>
      <label><input type="checkbox" checked={attention} onChange={e => focus(e.target.checked)}/> Needs attention only</label>
    </div>
    {!visible.length && <p>No matching turns. Clear the filters to review the whole conversation.</p>}
    {visible.map(row => <section key={row.number} className="space-y-2">
      <h3 className="sn-section">Round {row.number}{swarm.dispatch && ' · ' + phase(row.number)}</h3>
      <div className="grid gap-3 lg:grid-cols-2">
        {row.turns.map(t => <article key={t.id} className="glass-panel min-w-0 space-y-2 p-4">
          <Link className="sn-table-link" to={'/app/runs/' + encodeURIComponent(t.id)}>{t.agent} · {t.state}</Link>
          <p className="sn-table-sub">Version {t.version} · {t.updated ? new Date(t.updated).toLocaleString() : 'Unknown update time'}</p>
          {t.messages.map((m, i) => <div key={i} className="border-t border-[var(--zf-hairline)] pt-2">
            <p>{m.from ?? 'Operator'} → {t.agent}</p>
            {m.origins.length > 1 && <p className="sn-table-sub">Upstream participants · {m.origins.join(', ')}</p>}
            <Message text={m.text}/>
          </div>)}
        </article>)}
      </div>
    </section>)}
  </div>
}

export default function SwarmMonitor({ sessions, now }: { sessions: SessionView[]; now: number }) {
  const { conversations, ignored } = useMemo(() => monitor(sessions, now), [sessions, now])
  const [key, choose] = useState('')
  const current = key ? conversations.find(s => s.key === key) : conversations[0]
  return <div className="space-y-4">
    <SwarmBuilder/>
    <h2 className="sn-section">Swarm conversations · {conversations.length}</h2>
    <p>Based on visible session inputs. Only delivered messages appear. Text may contain sensitive or untrusted content.</p>
    {!!ignored && <p role="alert">{ignored} records skipped because their swarm metadata was incomplete or invalid.</p>}
    {conversations.length ? <select className="sn-select max-w-full" aria-label="Conversation" value={key}
      onChange={e => choose(e.target.value)}>
      <option value="">Follow most recently updated</option>
      {key && !current && <option value={key}>Conversation unavailable</option>}
      {conversations.map(s => <option value={s.key} key={s.key}>{s.runId} · {s.owner} · {s.status}</option>)}
    </select> : <p>No visible swarm turns. Start a conversation using the Python SDK or sentra-swarm CLI.</p>}
    {current && <SwarmComparison key={current.key} current={current} runs={conversations}/>}
    {current && <Timeline key={current.key} swarm={current}/>}
  </div>
}
