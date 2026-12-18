// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useCallback, useEffect, useId, useState } from 'react'
import { Link } from 'react-router'
import { useAuth } from '../contexts/AuthContext'
import { useToastContext } from '../contexts/ToastContext'
import ConfirmDialog from '../components/ConfirmDialog'
import { deleteA2aRemote, listA2aRemotes, putA2aRemote } from '../api/agentGateway'
import { formatUserError } from '../utils/apiError'
import { checkRemote, remoteHost, type A2aRemote, type RemoteErrors } from '../lib/a2aRemotes'
import './agentPanels.css'

function Page() {
  const toast = useToastContext()
  const [remotes, setRemotes] = useState<A2aRemote[] | null>(null)
  const [loadError, setLoadError] = useState('')
  const [name, setName] = useState('')
  const [url, setUrl] = useState('')
  const [timeout, setTimeoutText] = useState('')
  const [editing, setEditing] = useState(false)
  const [errors, setErrors] = useState<RemoteErrors>({})
  const [refusal, setRefusal] = useState('')
  const [busy, setBusy] = useState(false)
  const [removing, setRemoving] = useState<string | null>(null)
  const [removeError, setRemoveError] = useState('')
  const ids = { name: useId(), url: useId(), timeout: useId() }

  const load = useCallback(async () => {
    setLoadError('')
    try {
      setRemotes((await listA2aRemotes()).remotes)
    } catch (e) {
      setLoadError(formatUserError(e))
    }
  }, [])
  useEffect(() => {
    void load()
  }, [load])

  function edit(r: A2aRemote) {
    setName(r.name)
    setUrl(r.url)
    setTimeoutText(r.timeout_seconds ? String(r.timeout_seconds) : '')
    setEditing(true)
    setErrors({})
    setRefusal('')
  }
  function reset() {
    setName('')
    setUrl('')
    setTimeoutText('')
    setEditing(false)
    setErrors({})
    setRefusal('')
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setRefusal('')
    const { remote, errors: found } = checkRemote(name.trim(), url, timeout)
    setErrors(found)
    if (!remote) return
    setBusy(true)
    try {
      await putA2aRemote(remote.name, remote.url, remote.timeout_seconds ?? undefined)
      toast.success(editing ? 'Remote updated' : 'Remote registered')
      reset()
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
      await deleteA2aRemote(target)
      toast.success('Remote removed')
      await load()
    } catch (err) {
      setRemoveError(`Could not remove ${target}: ${formatUserError(err)}`)
    }
  }

  return (
    <div className="pn-page">
      <h1 className="sn-page-title">A2A remotes</h1>
      <div className="pn-links">
        <Link className="auth-link" to="/app/agents">
          Registry
        </Link>
      </div>
      <section className="glass-panel pn-panel" aria-label="How remotes are used">
        <h2>What a registration does</h2>
        <ul>
          <li>It records the address of another agent's A2A endpoint. No credentials are stored or sent to it.</li>
          <li>
            The remote's host must also be on each calling agent's egress allowlist. A registration alone lets no agent
            reach it.
          </li>
          <li>
            Calls are made by agents, from inside their sandbox, through the egress broker. This page does not call a
            remote and has no way to test one.
          </li>
          <li>Only https is accepted, or http to a loopback address.</li>
        </ul>
      </section>

      <section className="glass-panel pn-panel" aria-label="Registered remotes">
        <h2>Registered remotes</h2>
        {loadError && (
          <p role="alert" className="pn-err">
            Could not load remotes: {loadError}
          </p>
        )}
        {removeError && (
          <p role="alert" className="pn-err">
            {removeError}
          </p>
        )}
        {remotes && remotes.length === 0 && <p>No remotes are registered.</p>}
        {remotes && remotes.length > 0 && (
          <div className="pn-table-wrap">
            <table className="sn-table">
              <caption>Registered A2A remotes</caption>
              <thead>
                <tr>
                  <th scope="col">Name</th>
                  <th scope="col">Endpoint</th>
                  <th scope="col">Host to allow</th>
                  <th scope="col">Time limit</th>
                  <th scope="col">Actions</th>
                </tr>
              </thead>
              <tbody>
                {remotes.map((r) => (
                  <tr key={r.name}>
                    <th scope="row">{r.name}</th>
                    <td>{r.url}</td>
                    <td>{remoteHost(r.url)}</td>
                    <td>{r.timeout_seconds ? r.timeout_seconds + ' s' : '120 s (default)'}</td>
                    <td>
                      <div className="pn-row">
                        <button className="zf-btn zf-btn-sm" aria-label={'Edit ' + r.name} onClick={() => edit(r)}>
                          Edit
                        </button>
                        <button className="zf-btn zf-btn-sm" aria-label={'Delete ' + r.name} onClick={() => setRemoving(r.name)}>
                          Delete
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <form className="glass-panel pn-panel" onSubmit={(e) => void submit(e)} aria-label={editing ? 'Edit remote' : 'Register a remote'}>
        <h2>{editing ? 'Edit ' + name : 'Register a remote'}</h2>
        <div className="pn-fields">
          <label htmlFor={ids.name}>
            Name
            <span className="pn-hint">a-z, 0-9 and -, up to 64. Agents call the remote by this name.</span>
            <input
              id={ids.name}
              className="sn-input"
              value={name}
              readOnly={editing}
              aria-invalid={errors.name ? true : undefined}
              onChange={(e) => setName(e.target.value)}
            />
            {errors.name && (
              <span className="pn-err" role="alert">
                {errors.name}
              </span>
            )}
          </label>
          <label htmlFor={ids.url}>
            Endpoint URL
            <span className="pn-hint">The JSON-RPC url from the remote's agent card</span>
            <input
              id={ids.url}
              className="sn-input"
              type="url"
              value={url}
              aria-invalid={errors.url ? true : undefined}
              onChange={(e) => setUrl(e.target.value)}
            />
            {errors.url && (
              <span className="pn-err" role="alert">
                {errors.url}
              </span>
            )}
          </label>
          <label htmlFor={ids.timeout}>
            Time limit (seconds)
            <span className="pn-hint">1 to 600, default 120. Approval waits count.</span>
            <input
              id={ids.timeout}
              className="sn-input"
              inputMode="numeric"
              value={timeout}
              aria-invalid={errors.timeout ? true : undefined}
              onChange={(e) => setTimeoutText(e.target.value)}
            />
            {errors.timeout && (
              <span className="pn-err" role="alert">
                {errors.timeout}
              </span>
            )}
          </label>
        </div>
        {refusal && (
          <p role="alert" className="pn-err">
            The runtime refused this remote: {refusal}
          </p>
        )}
        <div className="pn-row">
          <button type="submit" className="zf-btn zf-btn-primary" disabled={busy}>
            {editing ? 'Save changes' : 'Register'}
          </button>
          {(editing || name || url) && (
            <button type="button" className="zf-btn" onClick={reset}>
              Clear
            </button>
          )}
        </div>
      </form>

      {removing && (
        <ConfirmDialog
          title={'Delete remote ' + removing + '?'}
          message="Agents can no longer call this remote by name. Nothing else changes: egress allowlists are not touched."
          confirmLabel="Delete"
          onConfirm={() => void confirmRemove()}
          onCancel={() => setRemoving(null)}
        />
      )}
    </div>
  )
}

export default function A2aRemotes() {
  const { user } = useAuth()
  return user?.role === 'admin' ? <Page /> : <p role="alert">Administrator access required.</p>
}
