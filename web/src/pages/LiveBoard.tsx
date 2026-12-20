// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useEffect, useRef, useState } from 'react'
import { listSessions, type SessionView } from '../api/agents'
import { briefing, presence } from '../lib/liveBoard'

type Recognition = {
  lang: string
  onresult: (event: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void
  onerror: () => void
  onend: () => void
  start: () => void
  abort: () => void
}
type SpeechWindow = Window & {
  SpeechRecognition?: new () => Recognition
  webkitSpeechRecognition?: new () => Recognition
}

export function Dictate({ append }: { append: (text: string) => void }) {
  const [lang, choose] = useState('en-IN')
  const [listening, listen] = useState(false)
  const [status, tell] = useState('')
  const current = useRef<Recognition | null>(null)
  useEffect(() => () => {
    const previous = current.current
    current.current = null
    previous?.abort()
  }, [])
  function start() {
    const browser = window as SpeechWindow
    const Engine = browser.SpeechRecognition ?? browser.webkitSpeechRecognition
    if (!Engine) return tell('Speech recognition unavailable. Type your instruction instead.')
    if (current.current) return
    tell('')
    try {
      const speech = new Engine()
      current.current = speech
      speech.lang = lang
      speech.onresult = event => {
        if (current.current !== speech) return
        const text = event.results[0]?.[0]?.transcript?.trim()
        if (text) append(text)
      }
      speech.onerror = () => { if (current.current === speech) tell('Could not transcribe. Check microphone access.') }
      speech.onend = () => {
        if (current.current !== speech) return
        current.current = null
        listen(false)
      }
      speech.start()
      listen(true)
    } catch {
      current.current = null
      tell('Could not start dictation.')
    }
  }
  return <details>
    <summary>Voice input</summary>
    <p>Your browser may send audio to its speech provider. Dictation adds text to the draft. Review it before sending.</p>
    <div className="aw-actions">
      <select className="sn-input" value={lang} aria-label="Dictation language" disabled={listening} onChange={e => choose(e.target.value)}>
        {['en-IN','hi-IN','or-IN','bn-IN','en-US','fr-FR','es-ES','de-DE','ja-JP'].map(code => <option key={code}>{code}</option>)}
      </select>
      {listening ? <button type="button" className="zf-btn" onClick={() => {
        const previous = current.current
        current.current = null
        previous?.abort()
        listen(false)
      }}>Cancel listening</button> : <button type="button" className="zf-btn" onClick={start}>Dictate once</button>}
    </div>
    {status && <p role="status">{status}</p>}
  </details>
}

export default function LiveBoard({ initial, focus }: { initial: SessionView[]; focus: (name: string) => void }) {
  const [live, toggle] = useState(false)
  const [runs, set] = useState<SessionView[]>()
  const [now, tick] = useState(Date.now)
  const [error, fail] = useState(false)
  const speaking = useRef(false)
  useEffect(() => () => { if (speaking.current) window.speechSynthesis.cancel() }, [])
  useEffect(() => {
    if (!live) return
    let stopped = false
    let timer: ReturnType<typeof setTimeout>
    async function poll() {
      try {
        if (document.hidden) return
        const result = await listSessions()
        if (!stopped) { set(result.items ?? []); tick(Date.now()); fail(false) }
      } catch {
        if (!stopped) { set(undefined); fail(true) }
      } finally {
        if (!stopped) timer = setTimeout(poll, 15000)
      }
    }
    void poll()
    return () => { stopped = true; clearTimeout(timer) }
  }, [live])
  const rows = presence(live ? runs ?? [] : initial, now - 86400000)
  const summary = briefing(rows)
  return <details className="glass-panel p-4">
    <summary>Live agent board and daily briefing{live ? ' · monitoring' : ''}</summary>
    <div className="aw-stack">
      <label><input type="checkbox" checked={live} onChange={e => {
        set(undefined); tick(Date.now()); fail(false); toggle(e.target.checked)
      }}/> Refresh this board every 15 seconds while the page is visible</label>
      {live && !runs ? <p role="status">{error ? 'Runs unavailable. Retrying…' : 'Loading…'}</p> : <>
        <p>{summary}</p>
        <div className="aw-actions">
          <button className="zf-btn" disabled={typeof window === 'undefined' || !window.speechSynthesis} onClick={() => {
            const speech = new SpeechSynthesisUtterance(summary)
            if (speaking.current) window.speechSynthesis.cancel()
            speaking.current = true
            speech.onend = speech.onerror = () => { speaking.current = false }
            window.speechSynthesis.speak(speech)
          }}>Read counts aloud</button>
          <button className="zf-btn" onClick={() => window.speechSynthesis?.cancel()}>Stop audio</button>
        </div>
        <div className="aw-presence">
          {rows.map(r => <button type="button" key={r.agent} onClick={() => focus(r.agent)}>
            <strong>@{r.agent}</strong>
            <span>{r.running} running · {r.waiting} waiting</span>
            <span>{r.completed} completed · {r.failed} failed or expired</span>
            <meter aria-label="Completed fraction of recorded outcomes" min={0} max={r.completed + r.failed || 1} value={r.completed}/>
          </button>)}
        </div>
        <p>Select an agent to filter workspace items. Active runs can predate the 24-hour window. Refresh the workspace separately to reload the inbox.</p>
      </>}
    </div>
  </details>
}
