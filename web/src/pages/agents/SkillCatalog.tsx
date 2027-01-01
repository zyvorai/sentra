// Copyright 2027 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { useState } from 'react'
import { getSkillGates, promoteSkill, skillVersions, type SkillGate, type SkillRecord } from '../../api/agents'
import { Pill } from '../../components/ui'
import { GATE_LABEL, scoreLines, searchSkills } from '../../lib/skillCatalog'
import { formatUserError } from '../../utils/apiError'
import './skillPicker.css'

export function VersionList({ versions, current, gates, onPromote, busy }: {
  versions: SkillRecord[]
  current: string | null
  gates: SkillGate[]
  /** Absent: the viewer may not change what is current. */
  onPromote?: (version: string) => void
  busy?: boolean
}) {
  return (
    <ul className="space-y-2">
      {[...versions].reverse().map(v => {
        const gate = gates.find(g => g.version === v.version)
        return (
          <li key={v.version}>
            <code>{v.version}</code>{' '}
            {v.version === current && <Pill tone="ok">current</Pill>}{' '}
            {v.signature && <Pill>signed</Pill>}{' '}
            {gate && <Pill tone={gate.state === 'released' ? 'ok' : gate.state === 'held' ? 'bad' : 'idle'}>{GATE_LABEL[gate.state]}</Pill>}
            {gate?.reason && <p>{gate.reason}</p>}
            {gate && scoreLines(gate).map(line => <p key={line}>{line}</p>)}
            {onPromote && v.version !== current && (
              <button type="button" className="zf-btn zf-btn-sm" disabled={busy} aria-label={`Make ${v.version} current`} onClick={() => onPromote(v.version)}>
                Make current
              </button>
            )}
          </li>
        )
      })}
    </ul>
  )
}

function Versions({ name, isAdmin, refresh }: { name: string; isAdmin: boolean; refresh: () => Promise<void> }) {
  const [data, setData] = useState<{ versions: SkillRecord[]; current: string | null; gates: SkillGate[] } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function load() {
    setBusy(true)
    setError('')
    try {
      const [v, g] = await Promise.all([skillVersions(name), getSkillGates(name)])
      setData({ versions: v.versions, current: g.current, gates: g.items })
    } catch (e) {
      setError(formatUserError(e))
    } finally {
      setBusy(false)
    }
  }
  async function promote(version: string) {
    setBusy(true)
    setError('')
    try {
      await promoteSkill(name, version)
      await load()
      await refresh()
    } catch (e) {
      setError(formatUserError(e))
      setBusy(false)
    }
  }

  return (
    <div>
      <button type="button" className="zf-btn zf-btn-ghost zf-btn-sm" disabled={busy} aria-label={`${data ? 'Refresh' : 'Show'} versions of ${name}`} onClick={() => void load()}>
        {data ? 'Refresh versions' : 'Versions'}
      </button>
      {error && <p role="alert">{error}</p>}
      {data && <VersionList {...data} busy={busy} onPromote={isAdmin ? v => void promote(v) : undefined} />}
    </div>
  )
}

export default function SkillCatalog({ skills, loaded, isAdmin, refresh }: {
  skills: SkillRecord[]
  loaded: boolean
  isAdmin: boolean
  refresh: () => Promise<void>
}) {
  const [query, setQuery] = useState('')
  const visible = searchSkills(skills, query)
  return (
    <section className="glass-panel p-6 sk-panel">
      <h2 className="sn-section">Skills</h2>
      {skills.length === 0 ? (
        <p className="sn-empty">{loaded ? 'No skills are published.' : 'Loading…'}</p>
      ) : (
        <>
          <input type="search" className="input-field" aria-label="Search skills" placeholder="Name, description or scope" value={query} onChange={e => setQuery(e.target.value)} />
          {!visible.length && <p className="sn-empty">No matching skills.</p>}
          <ul className="sn-skills">
            {visible.map(s => (
              <li key={`${s.name}@${s.version}`}>
                <div>
                  <strong>{s.name}</strong>
                  <span className="sn-table-sub">{s.description || 'No description'}</span>
                  <Versions name={s.name} isAdmin={isAdmin} refresh={refresh} />
                </div>
                <Pill>{s.scope ? `scope: ${s.scope}` : 'every agent'}</Pill>
                <span className="sn-row-meta">
                  {s.signature ? 'signed · ' : ''}
                  {s.files.length} file{s.files.length === 1 ? '' : 's'}
                  {s.files.some(f => f.executable) ? ' · runs scripts' : ''}
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  )
}
