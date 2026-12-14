// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { useRef, useState } from 'react'
import { Bot, Plus, Upload, X } from 'lucide-react'
import { useAuth } from '../../contexts/AuthContext'
import { defaults, plan } from '../../lib/deploymentPlan'
import { ComputeFields, Review } from './ComputeFields'
import DeploymentControls from './DeploymentControls'
import { initialControls } from '../../lib/deploymentControls'
import SkillPicker from './SkillPicker'
import { deployAgent, type SkillRecord } from '../../api/agents'
import { Modal } from '../../components/ui'
import { useToastContext } from '../../contexts/ToastContext'
import { toastFailure } from '../../utils/toastError'
import { formatBytes } from '../../utils/format'

interface DeployAgentModalProps {
  open: boolean
  onClose: () => void
  onDeployed: () => void
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const result = reader.result as string
      const comma = result.indexOf(',')
      resolve(comma >= 0 ? result.slice(comma + 1) : result)
    }
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read file'))
    reader.readAsDataURL(file)
  })
}

export default function DeployAgentModal({ open, onClose, onDeployed }: DeployAgentModalProps) {
  const { user } = useAuth()
  const admin = user?.role === 'admin'
  const [controls, setControls] = useState(initialControls)
  const [compute, setCompute] = useState(defaults)
  const [skills, setSkills] = useState<SkillRecord[]>([])
  const [skillScope, setSkillScope] = useState('')
  const toast = useToastContext()
  const fileInputRef = useRef<HTMLInputElement>(null)

  const [name, setName] = useState('')
  const [template, setTemplate] = useState('')
  const [file, setFile] = useState<File | null>(null)
  const [credentials, setCredentials] = useState<string[]>([])
  const [egressHosts, setEgressHosts] = useState<string[]>([])
  const [allowPrivateNetworks, setAllowPrivateNetworks] = useState(false)
  const [runtimePort, setRuntimePort] = useState('8080')
  const [ttlSeconds, setTtlSeconds] = useState('')
  const [maxConcurrentSessions, setMaxConcurrentSessions] = useState('')
  const [idleHibernateSeconds, setIdleHibernateSeconds] = useState('')
  const [warmPoolSize, setWarmPoolSize] = useState('0')
  const [perUserHome, setPerUserHome] = useState(true)
  const [submitting, setSubmitting] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)

  const reset = () => {
    setControls(initialControls)
    setCompute(defaults)
    setSkills([])
    setSkillScope('')
    if (fileInputRef.current) fileInputRef.current.value = ''
    setName('')
    setTemplate('')
    setFile(null)
    setCredentials([])
    setEgressHosts([])
    setAllowPrivateNetworks(false)
    setRuntimePort('8080')
    setTtlSeconds('')
    setMaxConcurrentSessions('')
    setIdleHibernateSeconds('')
    setWarmPoolSize('0')
    setPerUserHome(true)
    setFormError(null)
  }

  const handleClose = () => {
    if (submitting) return
    reset()
    onClose()
  }

  const addCredentialRow = () => setCredentials((prev) => [...prev, ''])
  const updateCredentialRow = (i: number, value: string) =>
    setCredentials((prev) => prev.map((c, idx) => (idx === i ? value : c)))
  const removeCredentialRow = (i: number) => setCredentials((prev) => prev.filter((_, idx) => idx !== i))

  const addEgressHostRow = () => setEgressHosts((prev) => [...prev, ''])
  const updateEgressHostRow = (i: number, value: string) =>
    setEgressHosts((prev) => prev.map((h, idx) => (idx === i ? value : h)))
  const removeEgressHostRow = (i: number) => setEgressHosts((prev) => prev.filter((_, idx) => idx !== i))

  const draft = {
    name, template, compute, controls, credentials, egressHosts, allowPrivateNetworks,
    runtimePort, ttlSeconds, maxConcurrentSessions, idleHibernateSeconds,
    warmPoolSize, perUserHome, admin, skills, skillScope,
  }
  const result = plan(draft)

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    const { manifest } = result
    if (!manifest || submitting) return
    if (!file || !file.size) {
      setFormError('Select a non-empty bundle file to upload')
      return
    }
    setFormError(null)
    setSubmitting(true)
    try {
      const bundle_base64 = await readFileAsBase64(file)
      await deployAgent({ name: name.trim(), bundle_base64, manifest })
      toast.success(`Deployed ${name.trim()}`)
      reset()
      onDeployed()
    } catch (e2) {
      toastFailure(toast, 'Failed to deploy agent', e2)
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Modal open={open} onClose={handleClose} className="max-w-lg">
      <div className="flex items-center justify-between mb-4">
        <div className="flex items-center gap-3">
          <div className="icon-tile icon-tile-md icon-tile-blue">
            <Bot className="w-5 h-5" />
          </div>
          <div>
            <h2 className="text-lg font-bold text-[var(--zf-ink)]">Deploy agent</h2>
            <p className="text-xs text-[var(--zf-muted)]">Upload a bundle built with `fabric-agent build`</p>
          </div>
        </div>
        {!submitting && (
          <button
            type="button"
            onClick={handleClose}
            className="p-2 hover:bg-black/[0.04] rounded transition text-[var(--zf-muted)] hover:text-[var(--zf-ink)]" aria-label="Close" title="Close">
            <X className="w-4 h-4" />
          </button>
        )}
      </div>

      <form onSubmit={handleSubmit} className="space-y-4 max-h-[70vh] overflow-y-auto pr-1">


        <div>
          <label className="block text-sm font-medium text-[var(--zf-ink)] mb-2">Name</label>
          <input aria-label="Name"
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="research-agent"
            disabled={submitting}
            className="input-field font-mono text-sm"
            required
            autoFocus
          />
        </div>

        <div>
          <label className="block text-sm font-medium text-[var(--zf-ink)] mb-2">Template</label>
          <input aria-label="Template"
            type="text"
            value={template}
            onChange={(e) => setTemplate(e.target.value)}
            placeholder="node22-agent"
            disabled={submitting}
            className="input-field font-mono text-sm"
            required
          />
          <p className="text-xs text-[var(--zf-muted)] mt-1">
            FluxVM sandbox template name (registered separately from VM golden-image templates).
          </p>
        </div>

        <div>
          <label className="block text-sm font-medium text-[var(--zf-ink)] mb-2">Bundle file</label>
          <input
            ref={fileInputRef}
            type="file"
            accept=".mjs,.js"
            className="hidden"
            onChange={(e) => { setFile(e.target.files?.[0] ?? null); setFormError(null) }}
          />
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            disabled={submitting}
            className="zf-btn zf-btn-ghost w-full justify-start"
          >
            <Upload className="w-3.5 h-3.5" />
            {file ? `${file.name} (${formatBytes(file.size)})` : 'Choose bundle file…'}
          </button>
          <p className="text-xs text-[var(--zf-muted)] mt-1">
            Build one with <code>fabric-agent build agent.ts --out agent.bundle.mjs</code>. Keep it well under
            ~1.5MB — the request body is capped at 2MB.
          </p>
        </div>

        <div>
          <label className="block text-sm font-medium text-[var(--zf-ink)] mb-2">Credentials</label>
          <div className="space-y-2">
            {credentials.map((c, i) => (
              <div key={i} className="flex items-center gap-2">
                <input
                  type="text"
                  value={c}
                  onChange={(e) => updateCredentialRow(i, e.target.value)}
                  placeholder="anthropic"
                  disabled={submitting}
                  className="input-field text-sm flex-1"
                />
                <button
                  type="button"
                  onClick={() => removeCredentialRow(i)}
                  disabled={submitting}
                  className="p-1.5 rounded-md text-[var(--zf-muted)] hover:text-[var(--zf-danger-text)] hover:bg-red-50 transition-colors"
                  title="Remove"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            ))}
          </div>
          <button
            type="button"
            onClick={addCredentialRow}
            disabled={submitting}
            className="mt-2 flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-[var(--zf-surface)] border border-[var(--zf-hairline)] text-[var(--zf-ink)] hover:border-[var(--zf-hairline)] transition-colors"
          >
            <Plus className="w-3.5 h-3.5" />
            Add credential
          </button>
        </div>

        <div>
          <label className="block text-sm font-medium text-[var(--zf-ink)] mb-2">Egress allow hosts</label>
          <div className="space-y-2">
            {egressHosts.map((h, i) => (
              <div key={i} className="flex items-center gap-2">
                <input
                  type="text"
                  value={h}
                  onChange={(e) => updateEgressHostRow(i, e.target.value)}
                  placeholder="api.anthropic.com"
                  disabled={submitting}
                  className="input-field text-sm flex-1"
                />
                <button
                  type="button"
                  onClick={() => removeEgressHostRow(i)}
                  disabled={submitting}
                  className="p-1.5 rounded-md text-[var(--zf-muted)] hover:text-[var(--zf-danger-text)] hover:bg-red-50 transition-colors"
                  title="Remove"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            ))}
          </div>
          <button
            type="button"
            onClick={addEgressHostRow}
            disabled={submitting}
            className="mt-2 flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-[var(--zf-surface)] border border-[var(--zf-hairline)] text-[var(--zf-ink)] hover:border-[var(--zf-hairline)] transition-colors"
          >
            <Plus className="w-3.5 h-3.5" />
            Add egress host
          </button>
        </div>

        <label className="flex items-center gap-2 text-sm text-[var(--zf-ink)]">
          <input
            type="checkbox"
            checked={allowPrivateNetworks}
            onChange={(e) => setAllowPrivateNetworks(e.target.checked)}
            disabled={submitting}
          />
          Allow private/link-local egress destinations
        </label>

        <label className="flex items-center gap-2 text-sm text-[var(--zf-ink)]">
          <input
            type="checkbox"
            checked={!admin || perUserHome}
            onChange={(e) => setPerUserHome(e.target.checked)}
            disabled={submitting || !admin}
          />
          Per-user home volume (multi-tenant: each user gets their own disk)
        </label>

        {!admin && <p className="sn-card-sub">The gateway adds per-user storage for non-admin deployments.</p>}
        <DeploymentControls value={controls} update={setControls} hosts={egressHosts} disabled={submitting} />
        <ComputeFields value={compute} update={setCompute} disabled={submitting} />
        <SkillPicker selected={skills} update={setSkills} scope={skillScope} setScope={setSkillScope} disabled={submitting} />
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="block text-sm font-medium text-[var(--zf-ink)] mb-2">Runtime port</label>
            <input aria-label="Runtime port"
              type="number"
              min={1}
              value={runtimePort}
              onChange={(e) => setRuntimePort(e.target.value)}
              disabled={submitting}
              className="input-field text-sm"
            />
          </div>
          <div>
            <label className="block text-sm font-medium text-[var(--zf-ink)] mb-2">Warm pool size</label>
            <input aria-label="Warm pool size"
              type="number"
              min={0}
              max={64}
              value={warmPoolSize}
              onChange={(e) => setWarmPoolSize(e.target.value)}
              disabled={submitting}
              className="input-field text-sm"
            />
          </div>
          <div>
            <label className="block text-sm font-medium text-[var(--zf-ink)] mb-2">
              TTL (seconds) <span className="font-normal text-[var(--zf-muted)]">optional</span>
            </label>
            <input
              type="number"
              min={1}
              value={ttlSeconds}
              onChange={(e) => setTtlSeconds(e.target.value)}
              disabled={submitting}
              className="input-field text-sm"
            />
          </div>
          <div>
            <label className="block text-sm font-medium text-[var(--zf-ink)] mb-2">
              Max concurrent <span className="font-normal text-[var(--zf-muted)]">optional</span>
            </label>
            <input
              type="number"
              min={1}
              value={maxConcurrentSessions}
              onChange={(e) => setMaxConcurrentSessions(e.target.value)}
              disabled={submitting}
              className="input-field text-sm"
            />
          </div>
          <div className="col-span-2">
            <label className="block text-sm font-medium text-[var(--zf-ink)] mb-2">
              Idle hibernate (seconds) <span className="font-normal text-[var(--zf-muted)]">optional</span>
            </label>
            <input
              type="number"
              min={1}
              value={idleHibernateSeconds}
              onChange={(e) => setIdleHibernateSeconds(e.target.value)}
              disabled={submitting}
              className="input-field text-sm"
            />
          </div>
        </div>

        {formError && <p role="alert">{formError}</p>}
        <Review result={result} draft={draft} />
        <div className="flex justify-end gap-2 pt-2">
          <button type="button" onClick={handleClose} disabled={submitting} className="zf-btn zf-btn-ghost">
            Cancel
          </button>
          <button type="submit" disabled={submitting || !result.manifest} className="zf-btn zf-btn-primary">
            {submitting && <div className="w-3.5 h-3.5 border-2 border-white/30 border-t-white rounded-full animate-spin" />}
            {submitting ? 'Deploying…' : 'Deploy'}
          </button>
        </div>
      </form>
    </Modal>
  )
}
