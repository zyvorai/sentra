// Copyright 2027 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { useCallback, useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router'
import { RefreshCw } from 'lucide-react'
import { createProject, deleteProject, listMyProjects, listProjects, replaceProject, type Project } from '../api/agentGateway'
import { listAgents } from '../api/agents'
import { useAuth } from '../contexts/AuthContext'
import ProjectMemory from '../components/ProjectMemory'
import { budgetView, emptyForm, formOf, specOf, takenAgents, type ProjectForm } from '../lib/projects'
import { formatUserError } from '../utils/apiError'
import { Notice, Pill, type PillTone } from '../components/ui'
import '../styles/projects.css'

const TONE: Record<string, PillTone> = { ok: 'ok', warn: 'live', bad: 'bad', none: 'idle' }

export function ProjectCard({ project, admin, onEdit, onDelete, onMemory }: {
  project: Project; admin: boolean; onEdit: () => void; onDelete: () => void; onMemory?: () => void
}) {
  const budget = budgetView(project)
  return <li className="glass-panel prj-card">
    <div className="prj-head">
      <div>
        <h2>{project.name}</h2>
        {project.description && <p>{project.description}</p>}
        <p className="prj-meta">Owner {project.owner}{project.steward ? ' · Steward ' + project.steward : ''}</p>
      </div>
      <Pill tone={TONE[budget.tone]}>{budget.label}</Pill>
    </div>
    <p>{budget.text}</p>
    {budget.fraction !== null && <progress aria-label={project.name + ' budget used'} value={budget.fraction} max={1} />}
    <h3>Agents ({project.agents.length})</h3>
    {project.agents.length ? <ul className="prj-agents">{project.agents.map(a => <li key={a}>
      <Link className="auth-link" to="/app/agents">{a}</Link>{a === project.steward && ' (steward)'}
    </li>)}</ul> : <p>No agents yet.</p>}
    {(admin || onMemory) && <div className="prj-actions">
      {onMemory && <button className="zf-btn zf-btn-sm" onClick={onMemory}>Rules and memory of {project.name}</button>}
      {admin && <button className="zf-btn zf-btn-sm" onClick={onEdit}>Edit {project.name}</button>}
      {admin && <button className="zf-btn zf-btn-sm zf-btn-ghost" onClick={onDelete}>Delete {project.name}</button>}
    </div>}
  </li>
}

function Editor({ initial, projects, editing, agents, onSaved, onCancel }: {
  initial: ProjectForm; projects: Project[]; editing?: string; agents: string[]; onSaved: () => void; onCancel: () => void
}) {
  const [form, setForm] = useState(initial)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [newMember, setNewMember] = useState('')
  const addMember = () => {
    const id = newMember.trim()
    if (!id || id === form.owner.trim() || form.members.some(m => m.user_id === id)) return
    set({ members: [...form.members, { user_id: id, role: 'member' }] })
    setNewMember('')
  }
  const taken = useMemo(() => takenAgents(projects, editing), [projects, editing])
  const set = (part: Partial<ProjectForm>) => setForm(f => ({ ...f, ...part }))
  const toggle = (a: string) => set({
    agents: form.agents.includes(a) ? form.agents.filter(x => x !== a) : [...form.agents, a],
    steward: form.steward === a && form.agents.includes(a) ? '' : form.steward,
  })
  async function save(e: React.FormEvent) {
    e.preventDefault()
    const built = specOf(form)
    if ('error' in built) return setError(built.error)
    setBusy(true)
    setError('')
    try {
      if (editing) await replaceProject(editing, built.spec)
      else await createProject(built.spec)
      onSaved()
    } catch (err) {
      setError(formatUserError(err))
    } finally {
      setBusy(false)
    }
  }
  return <form className="glass-panel prj-form" onSubmit={save} aria-label={editing ? 'Edit project' : 'New project'}>
    <h2>{editing ? 'Edit project' : 'New project'}</h2>
    <label>Name<input className="sn-input" value={form.name} onChange={e => set({ name: e.target.value })} maxLength={80} required /></label>
    <label>Description<input className="sn-input" value={form.description} onChange={e => set({ description: e.target.value })} maxLength={500} /></label>
    <label>Owner<input className="sn-input" value={form.owner} onChange={e => set({ owner: e.target.value })} required /></label>
    <fieldset>
      <legend>Agents (an agent can be in one project)</legend>
      {agents.length === 0 && <p>No agents are deployed yet.</p>}
      {agents.map(a => {
        const other = taken.get(a)
        return <label key={a} className="prj-check">
          <input type="checkbox" checked={form.agents.includes(a)} disabled={!!other} onChange={() => toggle(a)} />
          {a}{other && ' · in ' + other}
        </label>
      })}
    </fieldset>
    <label>Steward (looks after the project; no extra access)
      <select className="sn-input" value={form.steward} onChange={e => set({ steward: e.target.value })}>
        <option value="">None</option>
        {form.agents.map(a => <option key={a}>{a}</option>)}
      </select>
    </label>
    <fieldset>
      <legend>Members (the owner is always one; an approver may decide what enters the memory)</legend>
      {form.members.map(m => <div key={m.user_id} className="prj-actions">
        <span>{m.user_id}</span>
        <select className="sn-input" aria-label={'Role of ' + m.user_id} value={m.role}
          onChange={e => set({ members: form.members.map(x => x.user_id === m.user_id ? { ...x, role: e.target.value as 'member' | 'approver' } : x) })}>
          <option value="member">Member</option><option value="approver">Approver</option>
        </select>
        <button type="button" className="zf-btn zf-btn-sm zf-btn-ghost" onClick={() => set({ members: form.members.filter(x => x.user_id !== m.user_id) })}>Remove {m.user_id}</button>
      </div>)}
      <div className="prj-actions">
        <input className="sn-input" aria-label="User to add" value={newMember} onChange={e => setNewMember(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addMember() } }} />
        <button type="button" className="zf-btn zf-btn-sm" onClick={addMember}>Add member</button>
      </div>
    </fieldset>
    <label>Preferred models (told to sessions, not enforced)<input className="sn-input" value={form.models} onChange={e => set({ models: e.target.value })} /></label>
    <label>Branch strategy<input className="sn-input" value={form.branchStrategy} onChange={e => set({ branchStrategy: e.target.value })} maxLength={500} /></label>
    <label className="prj-check"><input type="checkbox" checked={form.limitTools} onChange={e => set({ limitTools: e.target.checked })} />
      Limit the tools sessions may call through the tool gateway</label>
    {form.limitTools && <label>Allowed tools, one <code>server</code> or <code>server/tool</code> per line (empty allows none)
      <textarea className="sn-input" rows={4} value={form.tools} onChange={e => set({ tools: e.target.value })} /></label>}
    <label className="prj-check"><input type="checkbox" checked={form.hasBudget} onChange={e => set({ hasBudget: e.target.checked })} />
      Shared request budget for every agent in the project</label>
    {form.hasBudget && <div className="prj-budget">
      <label>Requests<input className="sn-input" inputMode="numeric" value={form.max} onChange={e => set({ max: e.target.value })} /></label>
      <label>Resets<select className="sn-input" value={form.resets} onChange={e => set({ resets: e.target.value as 'never' | 'daily' })}>
        <option value="daily">Every day (UTC)</option><option value="never">Never</option>
      </select></label>
    </div>}
    {error && <p role="alert">{error}</p>}
    <div className="prj-actions">
      <button className="zf-btn" type="submit" disabled={busy}>{editing ? 'Save changes' : 'Create project'}</button>
      <button className="zf-btn zf-btn-ghost" type="button" onClick={onCancel}>Cancel</button>
    </div>
  </form>
}

export default function Projects() {
  const { user } = useAuth()
  const admin = user?.role === 'admin'
  const [projects, setProjects] = useState<Project[] | null>(null)
  const [agents, setAgents] = useState<string[]>([])
  const [error, setError] = useState('')
  const [editor, setEditor] = useState<{ initial: ProjectForm; editing?: string } | null>(null)
  const [confirm, setConfirm] = useState<Project | null>(null)
  const [busy, setBusy] = useState(false)
  const [memory, setMemory] = useState<Project | null>(null)
  // The projects a non-admin belongs to, as the runtime sees it.
  const [mine, setMine] = useState<Set<string>>(new Set())
  const load = useCallback(async () => {
    const [p, a] = await Promise.allSettled([listProjects(), listAgents()])
    if (p.status === 'fulfilled') { setProjects(p.value.items ?? []); setError('') }
    else setError(formatUserError(p.reason))
    if (a.status === 'fulfilled') setAgents((a.value.items ?? []).map(x => x.name).sort())
  }, [])
  useEffect(() => { void load() }, [load])
  useEffect(() => {
    if (!user || admin) return
    // An account that cannot be matched to a member simply gets no buttons.
    listMyProjects().then(r => setMine(new Set((r.items ?? []).map(p => p.id)))).catch(() => setMine(new Set()))
  }, [user, admin])

  async function remove(p: Project) {
    setBusy(true)
    try { await deleteProject(p.id); setConfirm(null); setMemory(m => (m?.id === p.id ? null : m)); await load() }
    catch (err) { setError(formatUserError(err)) }
    finally { setBusy(false) }
  }

  return <div className="prj space-y-5">
    <header className="prj-head">
      <div><h1 className="sn-page-title">Projects</h1>
        <p className="sn-page-sub">Groups of agents with an owner and a request budget they share. A project&rsquo;s agents stop at its budget even when their own limits allow more.</p></div>
      <div className="prj-actions">
        <button className="zf-btn" onClick={() => void load()}><RefreshCw size={16} />Refresh</button>
        {admin && !editor && <button className="zf-btn" onClick={() => setEditor({ initial: emptyForm(user?.username ?? '') })}>New project</button>}
      </div>
    </header>
    {error && <Notice tone="error">{error}</Notice>}
    {editor && projects && <Editor key={editor.editing ?? 'new'} initial={editor.initial} projects={projects} editing={editor.editing}
      agents={agents} onCancel={() => setEditor(null)} onSaved={() => { setEditor(null); void load() }} />}
    {confirm && <div className="glass-panel prj-confirm" role="alertdialog" aria-label="Confirm delete">
      <p>Delete project {confirm.name}? Its agents and their runs are not affected; they simply stop sharing a budget.</p>
      <div className="prj-actions">
        <button className="zf-btn" disabled={busy} onClick={() => void remove(confirm)}>Delete project</button>
        <button className="zf-btn zf-btn-ghost" onClick={() => setConfirm(null)}>Keep it</button>
      </div>
    </div>}
    {memory && (admin || mine.has(memory.id)) && <ProjectMemory key={memory.id} project={memory} onClose={() => setMemory(null)}
      mine={!admin} canWrite={user?.role !== 'viewer'} />}
    {!projects ? (error ? null : <p role="status">Loading projects…</p>) : projects.length === 0 ?
      <p className="sn-empty">No projects yet.{admin ? ' Create one to give a group of agents a shared budget.' : ''}</p> :
      <ul className="prj-list">{projects.map(p => <ProjectCard key={p.id} project={p} admin={admin}
        onEdit={() => setEditor({ initial: formOf(p), editing: p.id })} onDelete={() => setConfirm(p)}
        onMemory={admin || mine.has(p.id) ? () => setMemory(p) : undefined} />)}</ul>}
  </div>
}
