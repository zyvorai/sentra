// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { useCallback, useEffect, useState } from 'react'
import { getCloudHosts, type CloudHosts, type CloudPeer, type CloudView } from '../api/cloud'
import { CheckStrip } from '../components/CheckStrip'
import { Notice, PageHeader, Pill, type PillTone } from '../components/ui'
import {
  capacityText, checkLabel, GUARD_WORD, headline, kvmText, mtuText, orNotReported, PROVIDER_LABEL,
  peerStatusText, STATUS_GLYPH, STATUS_WORD, type Tone,
} from '../lib/cloud'
import { formatUserError } from '../utils/apiError'
import './cloud.css'

const PILL: Record<Tone, PillTone> = { ok: 'ok', warn: 'idle', bad: 'bad', idle: 'idle' }

function Fact({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="cloud-fact">
      <dt>{label}</dt>
      <dd>{value}{hint && <span className="cloud-hint">{hint}</span>}</dd>
    </div>
  )
}

/** Facts for one host. `compact` is the per-host card; the full view adds the preflight strip and the list under it. */
export function HostFacts({ v }: { v: CloudView }) {
  const unreachable = v.conditions.some((c) => c.kind === 'metadata_unreachable')
  const none = v.cloud ? (unreachable ? 'Not reported (metadata unreachable)' : 'Not reported') : 'Not a cloud host'
  return (
    <dl className="cloud-facts">
      <Fact label="Provider" value={PROVIDER_LABEL[v.provider]} />
      <Fact label="Region" value={orNotReported(v.region, none)} />
      <Fact label="Zone" value={orNotReported(v.zone, none)} />
      <Fact label="Instance type" value={orNotReported(v.instance_type, none)} />
      <Fact label="Instance id" value={orNotReported(v.instance_id, none)} />
      <Fact label="Capacity" value={capacityText(v)} />
      <Fact label="KVM" value={kvmText(v)} />
      <Fact label="Time sync" value={`${STATUS_WORD[v.time_sync.status]}: ${v.time_sync.detail}`} />
      <Fact label="MTU" value={mtuText(v.mtu)} hint="No verdict: the right value depends on the network and any tunnel." />
      <Fact label="Metadata guard" value={`${GUARD_WORD[v.imds_guard.state]}: ${v.imds_guard.detail}`} />
    </dl>
  )
}

export function Conditions({ v }: { v: CloudView }) {
  const guard = v.imds_guard.state === 'inactive' ? v.imds_guard : null
  if (!v.conditions.length && !guard) return null
  return (
    <ul className="cloud-conditions">
      {v.conditions.map((c) => (
        <li key={c.kind} data-kind={c.kind}>
          <h3>{c.title}</h3>
          <p>{c.detail}</p>
          {c.remediation && <p className="cloud-fix"><strong>Fix:</strong> {c.remediation}</p>}
        </li>
      ))}
      {guard && (
        <li data-kind="guard_inactive">
          <h3>Metadata guard not active</h3>
          <p>{guard.detail}</p>
          {guard.remediation && <p className="cloud-fix"><strong>Fix:</strong> {guard.remediation}</p>}
        </li>
      )}
    </ul>
  )
}

function Preflight({ v }: { v: CloudView }) {
  return (
    <section className="cloud-section" aria-labelledby="cloud-pre">
      <h2 id="cloud-pre">Preflight</h2>
      <CheckStrip checks={v.checks} />
      <ul className="cloud-checks">
        {v.checks.map((c) => (
          <li key={c.name} data-status={c.status}>
            <span className="cloud-mark" aria-hidden>{STATUS_GLYPH[c.status]}</span>
            <div>
              <strong>{checkLabel(c.name)}</strong> <span className="cloud-word">{STATUS_WORD[c.status]}</span>
              <p>{c.detail}</p>
              {c.fix && c.status !== 'pass' && <p className="cloud-fix"><strong>Fix:</strong> {c.fix}</p>}
            </div>
          </li>
        ))}
      </ul>
    </section>
  )
}

export function Banner({ v }: { v: CloudView }) {
  const h = headline(v)
  return (
    <div className="cloud-banner" data-tone={h.tone}>
      <Pill tone={PILL[h.tone]}>{h.tone === 'ok' ? 'Ready' : h.tone === 'bad' ? 'Blocked' : h.tone === 'warn' ? 'Attention' : 'Info'}</Pill>
      <div>
        <h2>{h.title}</h2>
        <p>{h.detail}</p>
      </div>
    </div>
  )
}

export function HostCard({ name, v }: { name: string; v: CloudView }) {
  const h = headline(v)
  return (
    <article className="cloud-card" data-tone={h.tone} aria-label={`${name}: ${h.title}`}>
      <header>
        <h3>{name}</h3>
        <Pill tone={PILL[h.tone]}>{h.title}</Pill>
      </header>
      <HostFacts v={v} />
      {v.conditions.filter((c) => c.kind !== 'not_cloud').map((c) => (
        <p key={c.kind} className="cloud-fix"><strong>{c.title}.</strong> {c.remediation || c.detail}</p>
      ))}
    </article>
  )
}

export function PeerCard({ p }: { p: CloudPeer }) {
  if (p.status === 'ok' && p.view) return <HostCard name={p.name} v={p.view} />
  return (
    <article className="cloud-card" data-tone="idle" aria-label={`${p.name}: ${peerStatusText(p.status)}`}>
      <header>
        <h3>{p.name}</h3>
        <Pill tone="idle">{peerStatusText(p.status)}</Pill>
      </header>
      <p className="cloud-note">{(p.message ?? 'This host did not return its cloud facts').replace(/\.?$/, '.')} No facts are shown for it rather than a guess.</p>
    </article>
  )
}

export default function CloudReadiness() {
  const [data, setData] = useState<CloudHosts | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(true)

  const load = useCallback(async (refresh: boolean) => {
    setBusy(true)
    try {
      setData(await getCloudHosts(refresh))
      setError('')
    } catch (e) {
      setError(formatUserError(e))
    } finally {
      setBusy(false)
    }
  }, [])

  useEffect(() => { void load(false) }, [load])

  const v = data?.local.view
  const multi = (data?.peers.length ?? 0) > 0
  return (
    <div className="cloud-page">
      <PageHeader
        title="Cloud"
        description="Where this host runs, and whether it can start FluxVM microVMs there."
        onRefresh={() => void load(true)}
        refreshing={busy}
      />
      {error && <Notice tone="error">Could not load cloud facts: {error}</Notice>}
      {!v && !error && <p className="cloud-note" role="status">Reading this host&apos;s cloud facts…</p>}
      {v && (
        <>
          <Banner v={v} />
          <Conditions v={v} />
          <section className="cloud-section" aria-labelledby="cloud-facts">
            <h2 id="cloud-facts">{multi ? `This host${data.local.hostname ? ` · ${data.local.hostname}` : ''}` : 'Host facts'}</h2>
            <HostFacts v={v} />
          </section>
          <Preflight v={v} />
          {multi && (
            <section className="cloud-section" aria-labelledby="cloud-hosts">
              <h2 id="cloud-hosts">Federated hosts</h2>
              <p className="cloud-note">Each host answers for itself. A host that is down, refuses the token, or runs a version without this page shows why, not an empty card.</p>
              <div className="cloud-cards">
                {data.peers.map((p) => <PeerCard key={p.id} p={p} />)}
              </div>
            </section>
          )}
          <p className="cloud-note">
            Read-only. The only network request is the instance metadata request the check already makes; no cloud API is called and no credential is read. Facts are cached for 30 seconds.
          </p>
        </>
      )}
    </div>
  )
}
