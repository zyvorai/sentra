// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useCallback, useEffect, useId, useState } from 'react'
import { Link } from 'react-router'
import { useAuth } from '../contexts/AuthContext'
import { useToastContext } from '../contexts/ToastContext'
import ConfirmDialog from '../components/ConfirmDialog'
import CopyButton from '../components/CopyButton'
import { createEmailWebhook, deleteWebhook, listWebhooks } from '../api/agentGateway'
import { listAgents } from '../api/agents'
import { formatUserError } from '../utils/apiError'
import {
  SIGNATURE_HEADER,
  describeBounds,
  ingressPath,
  parseMaxRuns,
  parseSenders,
  splitWebhooks,
  type Webhook,
} from '../lib/emailTriggers'
import './agentPanels.css'

/** What the one-time box holds. It lives only in this component's state: it is never written to storage or the URL. */
interface Reveal {
  id: string
  agent: string
  secret: string
}

function Page() {
  const toast = useToastContext()
  const [hooks, setHooks] = useState<Webhook[] | null>(null)
  const [agents, setAgents] = useState<string[]>([])
  const [loadError, setLoadError] = useState('')
  const [agent, setAgent] = useState('')
  const [senders, setSenders] = useState('')
  const [maxRuns, setMaxRuns] = useState('')
  const [errors, setErrors] = useState<{ agent?: string; senders?: string; maxRuns?: string }>({})
  const [refusal, setRefusal] = useState('')
  const [busy, setBusy] = useState(false)
  const [reveal, setReveal] = useState<Reveal | null>(null)
  const [removing, setRemoving] = useState<Webhook | null>(null)
  const [removeError, setRemoveError] = useState('')
  const ids = { agent: useId(), senders: useId(), runs: useId() }

  const load = useCallback(async () => {
    setLoadError('')
    try {
      setHooks((await listWebhooks()).items)
    } catch (e) {
      setLoadError(formatUserError(e))
    }
  }, [])
  useEffect(() => {
    void load()
    listAgents()
      .then((r) => setAgents(r.items.map((a) => a.name)))
      .catch(() => undefined)
  }, [load])

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setRefusal('')
    const s = parseSenders(senders)
    const runs = parseMaxRuns(maxRuns)
    const found = {
      agent: agent ? undefined : 'Choose an agent.',
      senders: s.error,
      maxRuns: runs.error,
    }
    setErrors(found)
    if (found.agent || found.senders || found.maxRuns) return
    setBusy(true)
    try {
      const created = await createEmailWebhook(agent, s.senders, runs.value)
      setReveal({ id: created.id, agent: created.agent, secret: created.secret })
      setAgent('')
      setSenders('')
      setMaxRuns('')
      await load()
    } catch (err) {
      setRefusal(formatUserError(err))
    } finally {
      setBusy(false)
    }
  }

  async function confirmRemove() {
    const target = removing
    setRemoving(null)
    if (!target) return
    setRemoveError('')
    try {
      await deleteWebhook(target.id)
      if (reveal?.id === target.id) setReveal(null)
      toast.success('Email trigger deleted')
      await load()
    } catch (err) {
      setRemoveError(`Could not delete the trigger for ${target.agent}: ${formatUserError(err)}`)
    }
  }

  const { email, hidden } = splitWebhooks(hooks ?? [])

  return (
    <div className="pn-page">
      <h1 className="sn-page-title">Email triggers</h1>
      <div className="pn-links">
        <Link className="auth-link" to="/app/agents">
          Registry
        </Link>
        <Link className="auth-link" to="/app/triggers/webhooks">
          Webhook setup
        </Link>
      </div>

      <section className="glass-panel pn-panel" aria-label="How email triggers work">
        <h2>How it works</h2>
        <ul>
          <li>Sentra runs no mail server. A mail provider or relay posts each message to the trigger's address.</li>
          <li>
            The relay must verify SPF, DKIM and DMARC before it posts. Sentra only sees what the relay sends and checks
            the sender against the list below; it cannot tell a forged sender from a real one.
          </li>
          <li>
            The relay posts to <code>{ingressPath('<id>')}</code> on the agent runtime, signed with the secret. That
            route is loopback-only unless you expose it, and it is not reachable through this console.
          </li>
          <li>Mail from a sender not on the list is answered with success and starts no run.</li>
        </ul>
      </section>

      {reveal && (
        <section className="glass-panel pn-panel pn-secret" role="region" aria-label="Signing secret, shown once">
          <h2>Copy the signing secret now</h2>
          <p>
            This is the only time it is shown. It is not stored by this page and cannot be read back; if you lose it,
            delete this trigger and create another.
          </p>
          <code data-testid="secret">{reveal.secret}</code>
          <div className="pn-row">
            <CopyButton text={reveal.secret} label="Copy secret" successMessage="Secret copied" />
          </div>
          <p>
            Trigger for <strong>{reveal.agent}</strong>. Post the normalized message JSON to{' '}
            <code>{ingressPath(reveal.id)}</code> with the header <code>{SIGNATURE_HEADER}</code> set to{' '}
            <code>sha256=&lt;hex&gt;</code>, the HMAC-SHA256 of the raw body under the secret.
          </p>
          <div className="pn-row">
            <button className="zf-btn zf-btn-primary" onClick={() => setReveal(null)}>
              I have saved it, hide the secret
            </button>
          </div>
        </section>
      )}

      <section className="glass-panel pn-panel" aria-label="Email triggers">
        <h2>Email triggers</h2>
        {loadError && (
          <p role="alert" className="pn-err">
            Could not load triggers: {loadError}
          </p>
        )}
        {removeError && (
          <p role="alert" className="pn-err">
            {removeError}
          </p>
        )}
        {hooks && email.length === 0 && <p>No email triggers exist.</p>}
        {hidden > 0 && (
          <p>
            {hidden} other webhook{hidden === 1 ? ' is' : 's are'} not shown. This page lists only email triggers.
          </p>
        )}
        {email.length > 0 && (
          <div className="pn-table-wrap">
            <table className="sn-table">
              <caption>Email triggers</caption>
              <thead>
                <tr>
                  <th scope="col">Agent</th>
                  <th scope="col">Allowed senders</th>
                  <th scope="col">Runs</th>
                  <th scope="col">Limits</th>
                  <th scope="col">Status</th>
                  <th scope="col">Address</th>
                  <th scope="col">Actions</th>
                </tr>
              </thead>
              <tbody>
                {email.map((w) => (
                  <tr key={w.id}>
                    <th scope="row">{w.agent}</th>
                    <td>{(w.senders ?? []).join(', ')}</td>
                    <td>{w.runs}</td>
                    <td>{describeBounds(w.bounds)}</td>
                    <td>{w.enabled ? 'Enabled' : 'Stopped: ' + (w.stopped_reason ?? 'disabled')}</td>
                    <td>
                      <code>{ingressPath(w.id)}</code>
                    </td>
                    <td>
                      <button className="zf-btn zf-btn-sm" aria-label={'Delete trigger for ' + w.agent} onClick={() => setRemoving(w)}>
                        Delete
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <form className="glass-panel pn-panel" onSubmit={(e) => void submit(e)} aria-label="Create an email trigger">
        <h2>Create an email trigger</h2>
        <div className="pn-fields">
          <label htmlFor={ids.agent}>
            Agent
            <select
              id={ids.agent}
              className="sn-input"
              value={agent}
              aria-invalid={errors.agent ? true : undefined}
              onChange={(e) => setAgent(e.target.value)}
            >
              <option value="">Choose an agent</option>
              {agents.map((a) => (
                <option key={a} value={a}>
                  {a}
                </option>
              ))}
            </select>
            {errors.agent && (
              <span className="pn-err" role="alert">
                {errors.agent}
              </span>
            )}
          </label>
          <label htmlFor={ids.runs}>
            Maximum runs
            <span className="pn-hint">Optional. Empty means no cap.</span>
            <input
              id={ids.runs}
              className="sn-input"
              inputMode="numeric"
              value={maxRuns}
              aria-invalid={errors.maxRuns ? true : undefined}
              onChange={(e) => setMaxRuns(e.target.value)}
            />
            {errors.maxRuns && (
              <span className="pn-err" role="alert">
                {errors.maxRuns}
              </span>
            )}
          </label>
        </div>
        <label htmlFor={ids.senders}>
          Allowed senders
          <span className="pn-hint">
            Required. Addresses (alice@example.com) or whole domains (@example.com), separated by commas, spaces or
            lines. A domain matches that exact domain only, not its subdomains.
          </span>
          <textarea
            id={ids.senders}
            className="sn-input"
            rows={3}
            value={senders}
            aria-invalid={errors.senders ? true : undefined}
            onChange={(e) => setSenders(e.target.value)}
          />
          {errors.senders && (
            <span className="pn-err" role="alert">
              {errors.senders}
            </span>
          )}
        </label>
        {refusal && (
          <p role="alert" className="pn-err">
            The runtime refused this trigger: {refusal}
          </p>
        )}
        <div className="pn-row">
          <button type="submit" className="zf-btn zf-btn-primary" disabled={busy}>
            Create trigger
          </button>
        </div>
      </form>

      {removing && (
        <ConfirmDialog
          title={'Delete the email trigger for ' + removing.agent + '?'}
          message="The relay's posts to this address will be refused. The signing secret stops working and cannot be recovered."
          confirmLabel="Delete"
          onConfirm={() => void confirmRemove()}
          onCancel={() => setRemoving(null)}
        />
      )}
    </div>
  )
}

export default function EmailTriggers() {
  const { user } = useAuth()
  return user?.role === 'admin' ? <Page /> : <p role="alert">Administrator access required.</p>
}
