// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { useCallback, useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router'
import { RefreshCw } from 'lucide-react'
import { getOrg, type OrgAgent, type OrgView } from '../api/agents'
import { allAgents, callRows, problemsByAgent, reportingForest, type TreeNode } from '../lib/org'
import { formatUserError } from '../utils/apiError'
import { Notice, Segmented } from '../components/ui'
import '../styles/orgChart.css'

function Who({ agent, problems }: { agent: OrgAgent; problems: string[] }) {
  return <span className="og-who">
    <Link className="auth-link" to="/app/agents">{agent.name}</Link>
    <small>{[agent.role, agent.owner && 'owner ' + agent.owner].filter(Boolean).join(' · ') || 'no role set'}</small>
    {problems.map(p => <small key={p} className="og-problem">Problem: {p}</small>)}
  </span>
}

export function Tree({ nodes, problems }: { nodes: TreeNode[]; problems: Map<string, string[]> }) {
  if (!nodes.length) return null
  return <ul className="og-tree">{nodes.map(n => <li key={n.agent.name}>
    <Who agent={n.agent} problems={problems.get(n.agent.name) ?? []} />
    <Tree nodes={n.reports} problems={problems} />
  </li>)}</ul>
}

export default function OrgChart() {
  const [org, setOrg] = useState<OrgView | null>(null)
  const [error, setError] = useState('')
  const [view, setView] = useState<'departments' | 'reporting' | 'calls'>('departments')
  const load = useCallback(async () => {
    try { setOrg(await getOrg()); setError('') } catch (e) { setError(formatUserError(e)) }
  }, [])
  useEffect(() => { void load() }, [load])

  const problems = useMemo(() => org ? problemsByAgent(org) : new Map<string, string[]>(), [org])
  const forest = useMemo(() => org ? reportingForest(allAgents(org)) : [], [org])
  const calls = useMemo(() => org ? callRows(org) : [], [org])
  const count = org ? allAgents(org).length : 0

  return <div className="og space-y-5">
    <header className="og-head">
      <div><h1 className="sn-page-title">Org chart</h1>
        <p className="sn-page-sub">Departments, reporting lines and who may call whom, as set in each agent&rsquo;s manifest. These are records for people to read; reporting lines grant no access.</p></div>
      <button className="zf-btn" onClick={() => void load()}><RefreshCw size={16} />Refresh</button>
    </header>
    {error && <Notice tone="error">{error}</Notice>}
    {!org ? (error ? null : <p role="status">Loading org chart…</p>) : <>
      {org.problems.length > 0 && <Notice tone="error">
        {org.problems.length} {org.problems.length === 1 ? 'problem' : 'problems'} in the org: {org.problems.map(p => p.agent + ' ' + p.problem).join('; ')}.
      </Notice>}
      {count === 0 ? <p className="sn-empty">No agents are deployed yet.</p> : <>
        <Segmented label="Show" value={view} onChange={setView} options={[
          { value: 'departments', label: 'Departments (' + org.departments.length + ')' },
          { value: 'reporting', label: 'Reporting lines' },
          { value: 'calls', label: 'May call (' + calls.length + ')' },
        ]} />
        {view === 'departments' && <div className="og-grid">
          {org.departments.map(d => <section key={d.name} className="glass-panel og-box">
            <h2>{d.name} ({d.agents.length})</h2>
            <ul>{d.agents.map(a => <li key={a.name}><Who agent={a} problems={problems.get(a.name) ?? []} />
              {a.reports_to && <small> · reports to {a.reports_to}</small>}</li>)}</ul>
          </section>)}
          {org.unassigned.length > 0 && <section className="glass-panel og-box">
            <h2>No department ({org.unassigned.length})</h2>
            <ul>{org.unassigned.map(a => <li key={a.name}><Who agent={a} problems={problems.get(a.name) ?? []} /></li>)}</ul>
          </section>}
        </div>}
        {view === 'reporting' && <section className="glass-panel og-box">
          <h2>Reporting lines</h2>
          <Tree nodes={forest} problems={problems} />
        </section>}
        {view === 'calls' && <section className="glass-panel og-box">
          <h2>Allowed calls between agents</h2>
          {!calls.length ? <p className="sn-empty">No agent lists other agents it may call.</p> : <ul>
            {calls.map(r => <li key={r.from}><strong>{r.from}</strong> may call {r.to.map((t, i) =>
              <span key={t.name}>{i ? ', ' : ''}{t.name}{!t.deployed && ' (not deployed)'}</span>)}</li>)}
          </ul>}
        </section>}
      </>}
    </>}
  </div>
}
