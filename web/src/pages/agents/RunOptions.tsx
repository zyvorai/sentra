// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useState } from 'react'
import { Link, useNavigate } from 'react-router'
import { createSession, type AgentRecord, type SessionView, type StartPolicy } from '../../api/agents'
import { useAuth } from '../../contexts/AuthContext'
import {
  defaults,
  labels,
  launcher,
  occupancy,
  optionProblem,
  parseInput,
  sessionBody,
  type Options,
} from '../../lib/sessionStart'
import { formatUserError } from '../../utils/apiError'
import { RERUN_MAX } from '../../lib/rerun'

export function useSessionStart() {
  const { user } = useAuth()
  const admin = user?.role === 'admin'
  const [options, update] = useState<Options>(defaults)
  const [send] = useState(() => launcher(createSession))
  function start(agent: AgentRecord, input?: unknown, rerunOf?: string) {
    return send(
      sessionBody(agent, options, admin, input, rerunOf),
      JSON.stringify([user?.role, user?.id, user?.tenant]),
    )
  }
  return { options, update, admin, start, reset: () => update(defaults) }
}

export function RunOptions({
  agent,
  launch,
  busy,
}: {
  agent: AgentRecord
  launch: ReturnType<typeof useSessionStart>
  busy: boolean
}) {
  const { admin, options, update } = launch
  const issue = optionProblem(agent, options, admin)
  const pool = agent.manifest?.warm_pool_size ?? 0
  const ttl = agent.manifest?.ttl_seconds
  return (
    <fieldset className="space-y-3 min-w-0" disabled={busy}>
      <legend className="sn-section">Run options</legend>
      {admin ? (
        <label className="sn-field">
          <span>User ID {agent.manifest.home_volume?.per_user ? '(required)' : '(optional)'}</span>
          <input
            className="sn-input"
            aria-label="Run user ID"
            autoComplete="off"
            value={options.user}
            onChange={(e) => update({ ...options, user: e.target.value })}
          />
          <small>
            Use the intended owner’s ID. A per-user volume can be attached to only one active run at a
            time.
          </small>
        </label>
      ) : (
        <p className="sn-hint">The gateway assigns your signed-in identity.</p>
      )}
      <label className="sn-field">
        <span>Sandbox start policy</span>
        <select
          className="sn-input"
          aria-label="Start policy"
          value={options.policy}
          onChange={(e) => update({ ...options, policy: e.target.value as StartPolicy })}
        >
          {Object.entries(labels).map(([value, label]) => (
            <option value={value} key={value}>
              {label}
            </option>
          ))}
        </select>
      </label>
      <p className="sn-hint">
        {options.policy === 'cold-only'
          ? 'Always create a new sandbox.'
          : options.policy === 'require-warm'
            ? 'The runtime refuses the start if no ready sandbox is available.'
            : 'Use a ready sandbox when available, otherwise create one.'}{' '}
        Pool target · {pool}.
      </p>
      <label className="sn-field">
        <span>Lifetime in seconds (optional)</span>
        <input
          className="sn-input"
          aria-label="Run lifetime"
          inputMode="numeric"
          value={options.ttl}
          onChange={(e) => update({ ...options, ttl: e.target.value })}
          placeholder={ttl ? String(ttl) : 'Runtime default'}
        />
        <small>
          Leave blank to use {ttl ? ttl + ' seconds' : 'the runtime default'}. The timer starts at
          admission.
        </small>
      </label>
      {issue && (
        <p role="alert" className="sn-note">
          {issue}
        </p>
      )}
    </fieldset>
  )
}

export default function ConfigureRun({
  agent,
  sessions,
  close,
}: {
  agent: AgentRecord
  sessions: SessionView[]
  close: () => void
}) {
  const launch = useSessionStart()
  const navigate = useNavigate()
  const [text, edit] = useState('')
  const [kind, select] = useState<'text' | 'json'>('json')
  const [busy, working] = useState(false)
  const [error, fail] = useState('')
  const parsed = parseInput(text, kind)
  const slots = occupancy(agent, sessions, launch.options.user)
  const invalid = !!optionProblem(agent, launch.options, launch.admin) || 'error' in parsed
  async function submit() {
    if (busy || invalid || 'error' in parsed) return
    working(true)
    fail('')
    try {
      const run = await launch.start(agent, parsed.value)
      navigate('/app/runs/' + encodeURIComponent(run.id))
    } catch (e) {
      fail(formatUserError(e))
    } finally {
      working(false)
    }
  }
  return (
    <section className="space-y-3 min-w-0" aria-label="Configure run">
      <h3 className="sn-section">Start {agent.name}</h3>
      <p className="sn-hint">
        Live version · {agent.version}. The runtime selects the live version at admission. This run may
        write data or incur costs.
      </p>
      <label className="sn-field">
        Input format
        <select
          className="sn-input"
          aria-label="Input format"
          disabled={busy}
          value={kind}
          onChange={(e) => select(e.target.value as typeof kind)}
        >
          <option value="json">JSON</option>
          <option value="text">Plain text</option>
        </select>
      </label>
      <label className="sn-field">
        Input (optional)
        <textarea
          className="sn-code"
          aria-label="Run input"
          rows={5}
          disabled={busy}
          value={text}
          maxLength={RERUN_MAX}
          onChange={(e) => edit(e.target.value)}
        />
      </label>
      {'error' in parsed && (
        <p className="sn-note" role="alert">
          {parsed.error}
        </p>
      )}
      <RunOptions agent={agent} launch={launch} busy={busy} />
      <p className="sn-hint">
        {slots.active} visible active runs ·{' '}
        {slots.remaining === null ? 'No agent cap set' : slots.remaining + ' slots remaining'}.
        Availability can change.
      </p>
      {slots.existing && (
        <Link className="auth-link" to={'/app/runs/' + encodeURIComponent(slots.existing)}>
          Open existing run for this user
        </Link>
      )}
      {error && (
        <p role="alert" className="sn-note">
          {error} Retry unchanged to reuse the request ID. Check Runs before changing the request.
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <button
          className="zf-btn zf-btn-primary"
          type="button"
          disabled={busy || invalid}
          onClick={() => void submit()}
        >
          {busy ? 'Starting…' : 'Start configured run'}
        </button>
        <button className="zf-btn" type="button" disabled={busy} onClick={close}>
          Close
        </button>
      </div>
    </section>
  )
}
