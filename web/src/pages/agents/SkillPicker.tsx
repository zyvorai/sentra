// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useEffect, useState } from 'react'
import { listSkills, skillVersions, type SkillRecord } from '../../api/agents'
import { changes, findSkills, inventory, maxSkills, mount, pin, replacePin } from '../../lib/skillPins'
import { formatBytes } from '../../utils/format'
import './skillPicker.css'

function VersionChoice({
  name,
  selected,
  apply,
}: {
  name: string
  selected?: SkillRecord
  apply: (s: SkillRecord) => void
}) {
  const [data, set] = useState<Awaited<ReturnType<typeof skillVersions>> | null>(null)
  const [failed, fail] = useState(false)
  const [version, choose] = useState('')
  const [attempt, retry] = useState(0)
  useEffect(() => {
    const c = new AbortController()
    skillVersions(name, c.signal)
      .then((r) => {
        if (c.signal.aborted) return
        if (r.current.name !== name || r.versions.some((v) => v.name !== name))
          throw Error('Unexpected skill')
        set(r)
      })
      .catch(() => {
        if (!c.signal.aborted) fail(true)
      })
    return () => c.abort()
  }, [name, attempt])
  if (failed)
    return (
      <p role="alert">
        Version history unavailable.{' '}
        <button
          className="zf-btn"
          type="button"
          onClick={() => {
            fail(false)
            retry(attempt + 1)
          }}
        >
          Retry history
        </button>
      </p>
    )
  if (!data) return <p>Loading versions…</p>
  const versions = [data.current, ...data.versions.filter((s) => s.version !== data.current.version)]
  const candidate = versions.find((s) => s.version === version) ?? data.current
  const original = selected && selected.version !== candidate.version ? selected : data.current
  const diff = changes(original, candidate)
  const totals = inventory([candidate])
  return (
    <div className="sk-panel">
      <label>
        Published version
        <select
          className="input-field"
          value={candidate.version}
          onChange={(e) => choose(e.target.value)}
        >
          {versions.map((s) => (
            <option key={s.version} value={s.version}>
              {s.version} · {s.created_at} {s.version === data.current.version ? '(current)' : ''}
            </option>
          ))}
        </select>
      </label>
      <p>{candidate.description}</p>
      <p>
        {candidate.scope ? 'Scope ' + candidate.scope : 'Base skill'} · {totals.files} files ·{' '}
        {formatBytes(totals.bytes)} · {totals.executables} executable
      </p>
      <code>{mount(candidate)}</code>
      <details>
        <summary>Digest and file permissions</summary>
        <code>{candidate.digest_sha256}</code>
        {candidate.files.map((f) => (
          <p key={f.path}>
            {f.path} · {f.size} bytes · {f.executable ? 'executable' : 'read only'}
          </p>
        ))}
      </details>
      {original.version !== candidate.version && (
        <div>
          <strong>
            {original.version} → {candidate.version}
          </strong>
          {original.scope !== candidate.scope && (
            <p>
              Scope · {original.scope || 'Base'} → {candidate.scope || 'Base'}
            </p>
          )}
          {diff.map((d) => (
            <p key={d.path}>
              {d.path} ·{' '}
              {d.before
                ? d.before.size + ' bytes' + (d.before.executable ? ' executable' : '')
                : 'Absent'}{' '}
              →{' '}
              {d.after ? d.after.size + ' bytes' + (d.after.executable ? ' executable' : '') : 'Absent'}
            </p>
          ))}
          <p>
            File metadata changes · {diff.length}.  Content changes at the same size and permissions are not
            visible.
          </p>
        </div>
      )}
      <button
        className="zf-btn"
        type="button"
        disabled={selected?.version === candidate.version}
        onClick={() => apply(candidate)}
      >
        {selected ? 'Replace pin' : 'Pin version'}
      </button>
    </div>
  )
}

function Catalog({ selected, update }: { selected: SkillRecord[]; update: (s: SkillRecord[]) => void }) {
  const [catalog, set] = useState<SkillRecord[] | null>(null)
  const [failed, fail] = useState(false)
  const [attempt, retry] = useState(0)
  const [search, query] = useState('')
  const [filter, select] = useState('')
  const [active, open] = useState('')
  const [limit, show] = useState(10)
  useEffect(() => {
    let live = true
    listSkills()
      .then((r) => {
        if (live) set(r.items)
      })
      .catch(() => {
        if (live) fail(true)
      })
    return () => {
      live = false
    }
  }, [attempt])
  if (failed)
    return (
      <p role="alert">
        Skill catalog unavailable.{' '}
        <button
          type="button"
          className="zf-btn"
          onClick={() => {
            fail(false)
            retry(attempt + 1)
          }}
        >
          Retry catalog
        </button>
      </p>
    )
  if (!catalog) return <p>Loading skills…</p>
  const visible = findSkills(catalog, search, filter)
  return (
    <>
      <input
        className="input-field"
        type="search"
        aria-label="Search skills"
        placeholder="Skill, description, scope or file"
        value={search}
        onChange={(e) => {
          query(e.target.value)
          show(10)
        }}
      />
      <select
        aria-label="Skill type"
        className="input-field"
        value={filter}
        onChange={(e) => {
          select(e.target.value)
          show(10)
        }}
      >
        <option value="">All current skills</option>
        <option value="base">Base</option>
        <option value="scoped">Scoped</option>
        <option value="executable">Contains executables</option>
      </select>
      {!visible.length && <p>No matching skills.</p>}
      {visible.slice(0, limit).map((s) => {
        const existing = selected.find((v) => v.name === s.name)
        return (
          <div key={s.name}>
            <button
              type="button"
              className="zf-btn"
              aria-expanded={active === s.name}
              disabled={!existing && selected.length >= maxSkills}
              onClick={() => open(active === s.name ? '' : s.name)}
            >
              Inspect {s.name}
            </button>
            <p>
              {s.description} · {s.scope || 'Base'} · {s.version}
            </p>
            {active === s.name && (
              <VersionChoice
                name={s.name}
                selected={existing}
                apply={(v) => {
                  update(replacePin(selected, v))
                  open('')
                }}
              />
            )}
          </div>
        )
      })}
      {visible.length > limit && (
        <button className="zf-btn" type="button" onClick={() => show(limit + 10)}>
          More skills
        </button>
      )}
    </>
  )
}

export default function SkillPicker({
  selected,
  update,
  scope,
  setScope,
  disabled,
}: {
  selected: SkillRecord[]
  update: (s: SkillRecord[]) => void
  scope: string
  setScope: (s: string) => void
  disabled: boolean
}) {
  const [open, toggle] = useState(false)
  const totals = inventory(selected)
  return (
    <fieldset disabled={disabled} className="sk-panel text-sm">
      <legend>
        Skills · {selected.length}/{maxSkills}
      </legend>
      {selected.map((s) => (
        <div key={s.name}>
          <strong>{pin(s)}</strong> · {s.scope || 'Base'}
          <button
            className="zf-btn"
            type="button"
            aria-label={'Remove ' + s.name}
            onClick={() => update(selected.filter((v) => v.name !== s.name))}
          >
            Remove
          </button>
        </div>
      ))}
      {!!selected.length && (
        <p>
          {totals.files} files · {formatBytes(totals.bytes)} · {totals.executables} executable
        </p>
      )}
      {!!totals.scoped && (
        <label>
          Agent skill scope
          <input className="input-field" value={scope} onChange={(e) => setScope(e.target.value)} />
          The runtime checks this agent scope against operator policy for each scoped skill.
        </label>
      )}
      <button className="zf-btn" type="button" aria-expanded={open} onClick={() => toggle(!open)}>
        {open ? 'Close catalog' : 'Browse skills'}
      </button>
      {open && <Catalog selected={selected} update={update} />}
    </fieldset>
  )
}
