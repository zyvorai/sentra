// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router'
import { createTrigger, listDemos, listTriggers, type TriggerItem } from '../api/agents'
import { usePermissions } from '../hooks/usePermissions'
import {
  activation,
  catalog,
  health,
  limits,
  plan,
  senderConfig,
  validHook,
  type Catalog,
  type Plan,
} from '../lib/webhookSetup'
import sender from '../../scripts/sentra_webhook.py?raw'
import '../styles/agent-insights.css'

async function load() {
  const [demos, triggers] = await Promise.all([listDemos(), listTriggers()])
  return catalog(demos, triggers.items)
}

function download(name: string, text: string, type: string) {
  const link = document.createElement('a')
  link.href = URL.createObjectURL(new Blob([text], { type }))
  link.download = name
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 1000)
}

function Integration({ row, config }: { row: TriggerItem; config: Plan }) {
  const filename = 'webhook-' + row.id + '.json'
  return (
    <div className="space-y-3">
      <p>Runtime path</p>
      <code>{row.hook}</code>
      <p>
        Use Python 3.9 or newer. Both downloads exclude the secret. Review the script and verify the
        trigger ID in the configuration before use.
      </p>
      <div className="insight-legend">
        <button className="zf-btn" onClick={() => download('sentra_webhook.py', sender, 'text/plain')}>
          Download Python sender
        </button>
        <button
          className="zf-btn"
          onClick={() =>
            download(
              filename,
              JSON.stringify(senderConfig(row, config.demo), null, 2),
              'application/json',
            )
          }
        >
          Download configuration
        </button>
      </div>
      <p>
        Replace FILE with your local file path. The default check validates filename and size without
        connecting to the runtime.
      </p>
      <code>python3 sentra_webhook.py {filename} FILE</code>
      <p>
        For delivery, set SENTRA_RUNTIME_ORIGIN to the HTTPS origin of the agent runtime. Provide
        SENTRA_WEBHOOK_SECRET through your secret manager. Add <code>--send</code> to the command to
        start a real run. Check activity before resending after a timeout.
      </p>
      <details>
        <summary>Request format for other clients</summary>
        <p>
          POST raw file bytes to the runtime path. Send a printable ASCII basename of up to 128
          characters in X-Zyvor-Filename. Set X-Zyvor-Signature to sha256= followed by the lowercase
          hexadecimal HMAC-SHA256 of the exact body, using the secret text as the key. The response is
          synchronous.
        </p>
      </details>
    </div>
  )
}

function Handoff({
  created,
  config,
  finish,
}: {
  created: ReturnType<typeof activation>
  config: Plan
  finish: () => void
}) {
  const [visible, reveal] = useState(false)
  const [copied, mark] = useState('')
  const [saved, confirm] = useState(false)
  useEffect(() => {
    const hide = () => {
      if (document.hidden) reveal(false)
    }
    document.addEventListener('visibilitychange', hide)
    return () => document.removeEventListener('visibilitychange', hide)
  }, [])
  useEffect(() => {
    if (!visible) return
    const timer = setTimeout(() => reveal(false), 30000)
    return () => clearTimeout(timer)
  }, [visible])
  async function copy() {
    try {
      await navigator.clipboard.writeText(created.secret)
      mark('Secret copied. Clear your clipboard after saving.')
    } catch {
      mark('Clipboard unavailable. Reveal the secret to copy it manually.')
    }
  }
  return (
    <section className="glass-panel insight-panel">
      <h2>Webhook activated · {config.demo.title}</h2>
      <p role="alert">
        Save the secret before leaving this page. Sentra returns it only at creation. If you lose it,
        create a replacement and retire the old trigger.
      </p>
      <div className="insight-legend">
        <button className="zf-btn" aria-pressed={visible} onClick={() => reveal(!visible)}>
          {visible ? 'Hide secret' : 'Reveal for 30 seconds'}
        </button>
        <button className="zf-btn" onClick={copy}>
          Copy secret
        </button>
      </div>
      {visible && <code>{created.secret}</code>}
      {copied && <p role="status">{copied}</p>}
      <Integration row={created.hook} config={config} />
      <label>
        <input type="checkbox" checked={saved} onChange={(e) => confirm(e.target.checked)} /> I saved the
        secret
      </label>
      <button className="zf-btn zf-btn-primary" disabled={!saved} onClick={finish}>
        Discard secret and return
      </button>
    </section>
  )
}

function Activity({ data }: { data: Catalog }) {
  const [query, search] = useState('')
  const [issues, filter] = useState(false)
  const hooks = data.hooks.filter(
    (row) =>
      [row.use_case, row.id].some((value) => value.toLowerCase().includes(query.toLowerCase().trim())) &&
      (!issues ||
        !row.enabled ||
        row.last_error ||
        !validHook(row) ||
        !data.demos.some((d) => d.id === row.use_case)),
  )
  return (
    <section className="glass-panel insight-panel">
      <h2>
        Webhook activity · {hooks.length} of {data.hooks.length}
      </h2>
      <p>
        Counts show successful runs. The last attempt reflects use case execution. Requests rejected
        before execution do not appear here.
      </p>
      <div className="insight-line">
        <input
          className="sn-input"
          type="search"
          value={query}
          aria-label="Find webhook"
          placeholder="Use case or trigger ID"
          onChange={(e) => search(e.target.value)}
        />
        <label>
          <input type="checkbox" checked={issues} onChange={(e) => filter(e.target.checked)} /> Failed,
          disabled or misconfigured
        </label>
      </div>
      {hooks.map((row) => {
        const demo = data.demos.find((d) => d.id === row.use_case)
        const config = plan(data, row.use_case)
        const time = Date.parse(row.last_run_at ?? '')
        return (
          <article key={row.id} className="insight-incident space-y-2">
            <div className="insight-line">
              <strong>{demo?.title ?? row.use_case}</strong>
              <span>{health(row, demo)}</span>
            </div>
            <p>{row.id}</p>
            <p>
              {row.runs} successful runs · Last attempt{' '}
              {Number.isFinite(time) ? new Date(time).toLocaleString() : 'unavailable'}
            </p>
            {config && validHook(row) && row.enabled && (
              <details>
                <summary>Sender setup</summary>
                <Integration row={row} config={config} />
              </details>
            )}
          </article>
        )
      })}
    </section>
  )
}

function Setup() {
  const [data, setData] = useState<Catalog>()
  const [revision, reload] = useState(0)
  const [id, choose] = useState('')
  const [error, setError] = useState('')
  const [review, setReview] = useState<Plan>()
  const [created, setCreated] = useState<ReturnType<typeof activation>>()
  const [busy, setBusy] = useState(false)
  const [unknown, setUnknown] = useState(false)
  const mounted = useRef(false)
  const locked = useRef(false)
  useEffect(() => {
    let active = true
    mounted.current = true
    load()
      .then((result) => {
        if (active) {
          setData(result)
          choose(result.demos[0]?.id ?? '')
        }
      })
      .catch(() => {
        if (active) setError('Could not load webhooks and use cases.')
      })
    return () => {
      active = false
      mounted.current = false
    }
  }, [revision])
  function refresh() {
    setCreated(undefined)
    setData(undefined)
    setError('')
    setReview(undefined)
    setUnknown(false)
    reload((v) => v + 1)
  }
  async function activate() {
    if (!review || locked.current || unknown) return
    locked.current = true
    setBusy(true)
    let sent = false
    try {
      const latest = await load()
      if (!mounted.current) return
      setData(latest)
      const current = plan(latest, id)
      if (!current || current.fingerprint !== review.fingerprint) {
        setReview(undefined)
        setError('Webhook or use case settings changed. Review the current configuration again.')
        return
      }
      sent = true
      const reply = await createTrigger(current.body)
      if (mounted.current) setCreated(activation(reply, current))
    } catch {
      setReview(undefined)
      setUnknown(sent)
      setError(
        sent
          ? 'Activation unconfirmed. Refresh and inspect the list before creating another webhook.'
          : 'Could not recheck the configuration. No activation sent.',
      )
    } finally {
      locked.current = false
      setBusy(false)
    }
  }
  const selected = data && plan(data, id)
  return (
    <div className="insights space-y-5">
      <header className="insight-line">
        <div>
          <h1 className="sn-page-title">Agent webhooks</h1>
          <p className="sn-page-sub">Start a use case from a signed file delivery.</p>
        </div>
        {!created && !busy && (
          <>
            <Link className="auth-link" to="/app/triggers">
              All triggers
            </Link>
            <button className="zf-btn" disabled={!data && !error} onClick={refresh}>
              Refresh
            </button>
          </>
        )}
      </header>
      {error && <p role="alert">{error}</p>}
      {!data ? (
        !error && <p role="status">Loading webhooks…</p>
      ) : created && review ? (
        <Handoff created={created} config={review} finish={refresh} />
      ) : (
        <>
          <section className="glass-panel insight-panel">
            <h2>{review ? 'Review webhook' : 'New webhook'}</h2>
            {review ? (
              <strong>
                {review.demo.title} · {review.demo.id}
              </strong>
            ) : (
              <label>
                Use case
                <select className="sn-input" value={id} onChange={(e) => choose(e.target.value)}>
                  {!data.demos.some((d) => d.id === id) && <option value="">Select a use case</option>}
                  {data.demos.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.title} · {d.id}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {selected ? (
              <>
                <p>{selected.demo.description}</p>
                <p>
                  {selected.demo.accepts.join(', ')} · Maximum {limits(selected.demo).toLocaleString()}{' '}
                  bytes per delivery
                </p>
                {selected.demo.model && (
                  <p role="alert">
                    Extracted text goes to {selected.demo.model.model} at {selected.demo.model.host}.
                  </p>
                )}
                {selected.existing.length > 0 && (
                  <p>
                    {selected.existing.length} active webhooks already serve this use case. A new webhook
                    has its own secret and leaves existing endpoints active.
                  </p>
                )}
              </>
            ) : (
              <p>Select a use case that accepts files.</p>
            )}
            {review ? (
              <>
                <p>
                  Activation enables the endpoint immediately. Stay on this page to save the one-time
                  secret. No file will be submitted during setup.
                </p>
                <div className="insight-line">
                  <button className="zf-btn" disabled={busy} onClick={() => setReview(undefined)}>
                    Edit selection
                  </button>
                  <button className="zf-btn zf-btn-primary" disabled={busy} onClick={activate}>
                    {busy ? 'Activating…' : 'Activate webhook'}
                  </button>
                </div>
              </>
            ) : (
              <button
                className="zf-btn zf-btn-primary"
                disabled={!selected || unknown}
                onClick={() => {
                  if (selected) {
                    setReview(selected)
                    setError('')
                  }
                }}
              >
                Review webhook
              </button>
            )}
          </section>
          {!review && <Activity data={data} />}
        </>
      )}
    </div>
  )
}

export default function WebhookSetup() {
  const { canAdmin } = usePermissions()
  return canAdmin ? <Setup /> : <p role="alert">Administrator access required.</p>
}
