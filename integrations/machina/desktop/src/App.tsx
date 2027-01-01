// Copyright 2027 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { useCallback, useEffect, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import {
  addRecent,
  filterEvents,
  filterVms,
  isPlainRemote,
  normalizeEndpoint,
  parseRecent,
  stateCounts,
  tokenBelongsElsewhere,
  type FabricEvent,
  type VmRow,
} from './logic'

type ChatMessage = {
  role: 'user' | 'assistant'
  text: string
}

type Tab = 'dashboard' | 'events' | 'copilot'

type Auth = { endpoint: string; token: string | null }

const RECENT_KEY = 'machina.recentEndpoints'
const AUTO_REFRESH_MS = 10_000

function loadRecent(): string[] {
  try {
    return parseRecent(localStorage.getItem(RECENT_KEY))
  } catch {
    return []
  }
}

function saveRecent(recent: string[]) {
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(recent))
  } catch {
    // Remembering endpoints is a convenience only.
  }
}

export default function App() {
  const [tab, setTab] = useState<Tab>('dashboard')
  const [recent, setRecent] = useState(loadRecent)
  const [endpoint, setEndpoint] = useState(() => recent[0] ?? 'http://127.0.0.1:9095')
  const [token, setToken] = useState('')
  const [health, setHealth] = useState('')
  const [vms, setVms] = useState<VmRow[]>([])
  const [events, setEvents] = useState<FabricEvent[]>([])
  const [streamOn, setStreamOn] = useState(false)
  const [streamBusy, setStreamBusy] = useState(false)
  const [streamError, setStreamError] = useState('')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [chat, setChat] = useState<ChatMessage[]>([])
  const [question, setQuestion] = useState('')
  const [copilotBusy, setCopilotBusy] = useState(false)
  const [connected, setConnected] = useState<Auth | null>(null)
  const [autoRefresh, setAutoRefresh] = useState(false)
  const [updatedAt, setUpdatedAt] = useState('')
  const [vmFilter, setVmFilter] = useState('')
  const [eventFilter, setEventFilter] = useState('')

  const tokenUse = useRef<{ origin: string; token: string } | null>(null)
  const server = useRef('')
  // Bumped when the server changes, so late replies from the old one are dropped.
  const session = useRef(0)
  const refreshing = useRef(false)

  /** Checks the form before anything is sent. Returns null after showing why not. */
  function prepare(): Auth | null {
    let url: string
    try {
      url = normalizeEndpoint(endpoint)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      return null
    }
    if (tokenBelongsElsewhere(tokenUse.current, url, token)) {
      setToken('')
      setError('The endpoint changed, so the token was cleared. Enter the token for this server, or leave it empty.')
      return null
    }
    setError('')
    if (token) tokenUse.current = { origin: new URL(url).origin, token }
    if (server.current !== url) {
      server.current = url
      session.current += 1
      refreshing.current = false
      invoke('fabric_stop_events').catch(() => {})
      setStreamOn(false)
      setStreamError('')
      setConnected(null)
      setHealth('')
      setVms([])
      setEvents([])
      setChat([])
      setUpdatedAt('')
    }
    return { endpoint: url, token: token || null }
  }

  const refresh = useCallback(async (auth: Auth) => {
    if (refreshing.current) return
    refreshing.current = true
    const started = session.current
    const current = () => started === session.current
    setLoading(true)
    try {
      const h = await invoke<string>('fabric_health', auth)
      const list = await invoke<VmRow[]>('fabric_list_vms', auth)
      if (!current()) return
      setHealth(h)
      setVms(list)
      setUpdatedAt(new Date().toLocaleTimeString())
      setError('')
      setConnected(auth)
      setRecent((prev) => {
        const next = addRecent(prev, auth.endpoint)
        saveRecent(next)
        return next
      })
    } catch (e) {
      if (!current()) return
      setHealth('')
      setVms([])
      setUpdatedAt('')
      setError(String(e))
    } finally {
      if (current()) refreshing.current = false
      setLoading(false)
    }
  }, [])

  function connect() {
    const auth = prepare()
    if (auth) void refresh(auth)
  }

  function forgetRecent() {
    saveRecent([])
    setRecent([])
  }

  useEffect(() => {
    if (!autoRefresh || !connected) return
    const timer = setInterval(() => void refresh(connected), AUTO_REFRESH_MS)
    return () => clearInterval(timer)
  }, [autoRefresh, connected, refresh])

  useEffect(() => {
    let disposed = false
    const unlisten: (() => void)[] = []
    // Registration is async, so drop listeners that arrive after cleanup.
    const keep = (registration: Promise<() => void>) =>
      registration.then((off) => (disposed ? off() : unlisten.push(off)))

    keep(
      listen<FabricEvent>('fabric-event', (ev) => {
        setEvents((prev) => [ev.payload, ...prev.filter((p) => p.id !== ev.payload.id)].slice(0, 200))
      }),
    )
    keep(
      listen<string>('fabric-stream-error', (ev) => {
        setStreamError(String(ev.payload))
        setStreamOn(false)
      }),
    )
    keep(listen('fabric-stream-stopped', () => setStreamOn(false)))

    return () => {
      disposed = true
      unlisten.forEach((off) => off())
      invoke('fabric_stop_events').catch(() => {})
    }
  }, [])

  async function toggleStream() {
    setStreamError('')
    if (streamOn) {
      await invoke('fabric_stop_events')
      setStreamOn(false)
      return
    }
    const auth = prepare()
    if (!auth) return
    const started = session.current
    setStreamBusy(true)
    try {
      const live = await invoke<boolean>('fabric_start_events', auth)
      if (started === session.current) setStreamOn(live)
    } catch (e) {
      if (started === session.current) setStreamError(String(e))
    } finally {
      setStreamBusy(false)
    }
  }

  async function askCopilot() {
    const q = question.trim()
    if (!q) return
    const auth = prepare()
    if (!auth) return
    const started = session.current
    setQuestion('')
    setChat((prev) => [...prev, { role: 'user', text: q }])
    setCopilotBusy(true)
    let text: string
    try {
      text = await invoke<string>('fabric_copilot', { req: { ...auth, question: q } })
    } catch (e) {
      text = `Error: ${e}`
    } finally {
      setCopilotBusy(false)
    }
    if (started === session.current) setChat((prev) => [...prev, { role: 'assistant', text }])
  }

  const shownVms = filterVms(vms, vmFilter)
  const shownEvents = filterEvents(events, eventFilter)

  return (
    <div className="app">
      <header>
        <h1>Machina</h1>
        <p className="tagline">Sentra · Infrastructure Workbench (v0.1)</p>
        <nav className="tabs">
          {(['dashboard', 'events', 'copilot'] as Tab[]).map((t) => (
            <button
              key={t}
              type="button"
              className={tab === t ? 'tab active' : 'tab'}
              onClick={() => setTab(t)}
            >
              {t === 'dashboard' ? 'Dashboard' : t === 'events' ? 'Live events' : 'AI Copilot'}
            </button>
          ))}
        </nav>
      </header>

      <section className="panel connect">
        <label>
          Endpoint
          <input
            value={endpoint}
            list="recent-endpoints"
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            onChange={(e) => setEndpoint(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && connect()}
          />
        </label>
        <datalist id="recent-endpoints">
          {recent.map((r) => (
            <option key={r} value={r} />
          ))}
        </datalist>
        <label>
          Token (optional)
          <input
            type="password"
            value={token}
            onChange={(e) => setToken(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && connect()}
            placeholder="JWT from /api/auth/login"
          />
        </label>
        {token && isPlainRemote(endpoint) && (
          <p className="warning">This endpoint uses plain HTTP, so the token is sent unencrypted.</p>
        )}
        <div className="row">
          <button type="button" onClick={connect} disabled={loading}>
            {loading ? 'Connecting…' : 'Connect'}
          </button>
          {tab === 'events' && (
            <button type="button" className={streamOn ? 'secondary danger' : 'secondary'} onClick={toggleStream} disabled={streamBusy}>
              {streamOn ? 'Stop SSE stream' : 'Start SSE stream'}
            </button>
          )}
          {recent.length > 0 && (
            <button type="button" className="secondary" onClick={forgetRecent}>
              Forget saved endpoints
            </button>
          )}
          <label className="check">
            <input type="checkbox" checked={autoRefresh} onChange={(e) => setAutoRefresh(e.target.checked)} />
            Refresh every 10 s
          </label>
        </div>
        {error && <p className="error">{error}</p>}
        {health && (
          <p className="health">
            Health: {health}
            {updatedAt && <span className="muted"> · updated {updatedAt} from {connected?.endpoint}</span>}
          </p>
        )}
      </section>

      {tab === 'dashboard' && (
        <section className="panel">
          <h2>Virtual machines</h2>
          {vms.length === 0 ? (
            <p className="muted">No VMs loaded — connect to a Fabric cluster.</p>
          ) : (
            <>
            <p className="muted">
              {vms.length} total
              {stateCounts(vms).map(([state, n]) => ` · ${n} ${state.toLowerCase()}`)}
            </p>
            <input
              className="filter"
              type="search"
              aria-label="Filter VMs"
              placeholder="Filter by name or state"
              value={vmFilter}
              onChange={(e) => setVmFilter(e.target.value)}
            />
            <table>
              <thead>
                <tr>
                  <th>Name</th>
                  <th>State</th>
                  <th>CPUs</th>
                  <th>Memory (MB)</th>
                </tr>
              </thead>
              <tbody>
                {shownVms.map((vm) => (
                  <tr key={vm.name}>
                    <td>{vm.name}</td>
                    <td>{vm.state}</td>
                    <td>{vm.cpus}</td>
                    <td>{vm.memory}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            </>
          )}
        </section>
      )}

      {tab === 'events' && (
        <section className="panel">
          <h2>Live events (SSE)</h2>
          {streamError && <p className="error">{streamError}</p>}
          {!streamOn && events.length === 0 && (
            <p className="muted">Start the SSE stream to watch VM lifecycle events in real time.</p>
          )}
          {events.length > 0 && (
            <div className="row">
              <input
                className="filter"
                type="search"
                aria-label="Filter events"
                placeholder="Filter by VM, type or detail"
                value={eventFilter}
                onChange={(e) => setEventFilter(e.target.value)}
              />
              <button type="button" className="secondary" onClick={() => setEvents([])}>
                Clear list
              </button>
            </div>
          )}
          <ul className="event-list">
            {shownEvents.map((ev) => (
              <li key={ev.id}>
                <span className="ev-time">{ev.timestamp}</span>
                <span className={`ev-type ev-${ev.event_type}`}>{ev.event_type}</span>
                <span className="ev-vm">{ev.vm_name}</span>
                {ev.detail && <span className="ev-detail">{ev.detail}</span>}
              </li>
            ))}
          </ul>
        </section>
      )}

      {tab === 'copilot' && (
        <section className="panel copilot">
          <h2>AI Infrastructure Copilot (v0.1)</h2>
          <p className="muted">
            Rule-based assistant over live Fabric APIs — including per-VM metrics for performance questions. Local LLM integration planned for v0.4.
          </p>
          <div className="chat-log">
            {chat.length === 0 && (
              <p className="muted">Try: &quot;List VMs&quot;, &quot;Any unhealthy VMs?&quot;, &quot;What changed recently?&quot;</p>
            )}
            {chat.map((m, i) => (
              <div key={i} className={`chat-bubble ${m.role}`}>
                <strong>{m.role === 'user' ? 'You' : 'Machina'}</strong>
                <pre>{m.text}</pre>
              </div>
            ))}
          </div>
          <div className="chat-input row">
            <input
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              onKeyDown={(e) =>
                e.key === 'Enter' && !e.nativeEvent.isComposing && !copilotBusy && askCopilot()
              }
              placeholder="Why is my VM slow?"
              disabled={copilotBusy}
            />
            <button type="button" onClick={askCopilot} disabled={copilotBusy}>
              {copilotBusy ? '…' : 'Ask'}
            </button>
          </div>
        </section>
      )}

      <footer>
        <span>zyvor.dev</span>
      </footer>
    </div>
  )
}
