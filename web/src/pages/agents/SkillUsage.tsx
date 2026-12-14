// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useState } from 'react'
import { Link } from 'react-router'
import { listAgents, type AgentRecord, type SkillRecord } from '../../api/agents'
import { dependencies } from '../../lib/skillPins'
import './skillPicker.css'

const labels = {
  absent: 'Missing from catalog',
  current: 'Current',
  different: 'Different version',
  unpinned: 'No version',
}
export default function SkillUsage({ catalog }: { catalog: SkillRecord[] }) {
  const [agents, save] = useState<AgentRecord[] | null>(null)
  const [busy, loading] = useState(false)
  const [failed, fail] = useState(false)
  const [query, search] = useState('')
  const [filter, select] = useState('')
  const [limit, show] = useState(15)
  async function load() {
    loading(true)
    fail(false)
    save(null)
    try {
      save((await listAgents()).items)
    } catch {
      fail(true)
    } finally {
      loading(false)
    }
  }
  const rows = dependencies(agents ?? [], catalog)
  const term = query.trim().toLowerCase()
  const visible = rows.filter(
    (r) =>
      (!filter || filter === r.state) &&
      [r.name, r.agent, r.owner, r.version].some((v) => v?.toLowerCase().includes(term)),
  )
  return (
    <section className="sk-panel glass-panel p-6">
      <h2 className="sn-section">Skill usage</h2>
      <p>
        Compare visible deployed agents with the catalog loaded on this page. A different version can be
        intentional. Publishing a skill leaves existing pins unchanged.
      </p>
      <button className="zf-btn" disabled={busy} onClick={() => void load()}>
        {busy ? 'Checking…' : agents ? 'Refresh agents' : 'Check agent pins'}
      </button>
      {failed && <p role="alert">Unable to load agents. Retry the check.</p>}
      {agents && (
        <>
          <p role="status">
            References · {rows.length} · Agents · {new Set(rows.map((r) => r.agent)).size} ·{' '}
            Different version · {rows.filter((r) => r.state === 'different').length} ·{' '}
            {rows.filter((r) => r.state === 'absent').length} missing from catalog
          </p>
          <input
            type="search"
            className="input-field"
            aria-label="Search agent pins"
            placeholder="Agent, owner, skill or version"
            value={query}
            onChange={(e) => {
              search(e.target.value)
              show(15)
            }}
          />
          <select
            className="input-field"
            aria-label="Pin status"
            value={filter}
            onChange={(e) => {
              select(e.target.value)
              show(15)
            }}
          >
            <option value="">All references</option>
            {Object.entries(labels).map(([key, label]) => (
              <option key={key} value={key}>
                {label}
              </option>
            ))}
          </select>
          {!visible.length && <p>No matching references.</p>}
          {visible.slice(0, limit).map((r, i) => (
            <article key={i}>
              <strong>
                {r.agent} · {r.owner || 'No owner'}
              </strong>
              <p>
                {r.name} · {r.version || 'Unpinned'} · {labels[r.state as keyof typeof labels]}{' '}
                {r.state === 'different' && ' · Current ' + r.latest}
              </p>
            </article>
          ))}
          {visible.length > limit && (
            <button className="zf-btn" onClick={() => show(limit + 15)}>
              Show more references
            </button>
          )}
          <Link className="auth-link" to="/app/agents">
            Open Registry
          </Link>
        </>
      )}
    </section>
  )
}
