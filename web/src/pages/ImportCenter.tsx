// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { useState } from 'react'
import { Link } from 'react-router'
import { deployTemplate, importSkillLibrary, type LibraryPreview, type TemplatePreview } from '../api/agents'
import { useAuth } from '../contexts/AuthContext'
import { grantSentences, needsCare, sourceProblem, summariseLibrary } from '../lib/importFlow'
import { formatUserError } from '../utils/apiError'
import { Notice, Pill, Segmented } from '../components/ui'
import '../styles/importCenter.css'

export function TemplateReview({ t }: { t: TemplatePreview }) {
  return <div className="ic-review" aria-label="Template preview">
    <h3>{t.name} from {t.repo}</h3>
    <p>Commit {t.commit}{t.path && ' · folder ' + t.path} · {t.bundle_bytes.toLocaleString()} bytes in {t.files.length} files</p>
    {needsCare(t) && <Notice tone="error">This template asks for outside access. Read each line below before you deploy.</Notice>}
    <h4>If you deploy it, the agent:</h4>
    <ul>{grantSentences(t).map(s => <li key={s}>{s}</li>)}</ul>
    <details><summary>Files ({t.files.length})</summary><ul>{t.files.map(f => <li key={f}>{f}</li>)}</ul></details>
  </div>
}

export function LibraryReview({ l }: { l: LibraryPreview }) {
  const s = summariseLibrary(l)
  return <div className="ic-review" aria-label="Library preview">
    <h3>{l.skills.length} skills from {l.repo}</h3>
    <p>Commit {l.commit}{l.path && ' · folder ' + l.path}{l.prefix && ' · prefix ' + l.prefix}{l.scope && ' · scope ' + l.scope}</p>
    <p>{s.text}</p>
    {l.skills.some(k => k.signature === 'refused') && <Notice tone="error">This runtime only accepts signed skills, so the whole import is refused until every skill carries a signature from a trusted author.</Notice>}
    {s.blocked && <Notice tone="error">Some skills already exist with different content, so the whole import is refused. Add a prefix to import them under new names.</Notice>}
    <ul>{l.skills.map(k => <li key={k.name}>
      <strong>{k.name}</strong> <Pill tone={k.status === 'conflict' ? 'bad' : k.status === 'new' ? 'ok' : 'idle'}>{k.status}</Pill>
      {k.signature === 'verified' && <Pill tone="ok">signature verified</Pill>}
      {k.signature === 'refused' && <Pill tone="bad">signature refused</Pill>}
      {k.description && <small> {k.description}</small>}
      {k.executable.length > 0 && <small> Executable: {k.executable.join(', ')}</small>}
    </li>)}</ul>
  </div>
}

function Source({ repo, setRepo, commit, setCommit, path, setPath, locked, children }: {
  repo: string; setRepo: (v: string) => void; commit: string; setCommit: (v: string) => void; path: string; setPath: (v: string) => void
  locked: boolean; children?: React.ReactNode
}) {
  return <>
    <label>Public GitHub repository<input className="sn-input" placeholder="owner/repo" value={repo} onChange={e => setRepo(e.target.value)} readOnly={locked} /></label>
    <label>Full commit hash (40 characters)<input className="sn-input" value={commit} onChange={e => setCommit(e.target.value)} readOnly={locked} spellCheck={false} /></label>
    <label>Folder in the repository (optional)<input className="sn-input" value={path} onChange={e => setPath(e.target.value)} readOnly={locked} /></label>
    {children}
  </>
}

function TemplateImport() {
  const [name, setName] = useState('')
  const [repo, setRepo] = useState('')
  const [commit, setCommit] = useState('')
  const [path, setPath] = useState('')
  const [preview, setPreview] = useState<TemplatePreview | null>(null)
  const [error, setError] = useState('')
  const [done, setDone] = useState('')
  const [busy, setBusy] = useState(false)
  const body = () => ({ name: name.trim(), repo: repo.trim(), commit: commit.trim(), ...(path.trim() ? { path: path.trim() } : {}) })

  async function review(e: React.FormEvent) {
    e.preventDefault()
    setDone('')
    const problem = sourceProblem(repo, commit) ?? (name.trim() ? null : 'Give the agent a name.')
    if (problem) return setError(problem)
    setBusy(true); setError('')
    try {
      const r = await deployTemplate(body())
      if ('preview' in r) setPreview(r.template); else setError('The server deployed without a preview. Check the agent list.')
    } catch (err) { setError(formatUserError(err)) } finally { setBusy(false) }
  }
  async function confirm() {
    if (!preview) return
    setBusy(true); setError('')
    try {
      await deployTemplate({ ...body(), confirm: preview.digest })
      setDone(`Deployed ${name.trim()} from commit ${preview.commit.slice(0, 12)}.`)
      setPreview(null)
    } catch (err) { setError(formatUserError(err)) } finally { setBusy(false) }
  }
  return <form className="glass-panel ic-box" onSubmit={review} aria-label="Import an agent template">
    <h2>Agent template</h2>
    <label>Name for the new agent<input className="sn-input" value={name} onChange={e => setName(e.target.value)} readOnly={!!preview} /></label>
    <Source repo={repo} setRepo={setRepo} commit={commit} setCommit={setCommit} path={path} setPath={setPath} locked={!!preview} />
    {error && <p role="alert">{error}</p>}
    {done && <p role="status">{done} <Link className="auth-link" to="/app/agents">See the registry</Link></p>}
    {preview && <TemplateReview t={preview} />}
    <div className="ic-actions">
      {!preview ? <button className="zf-btn" type="submit" disabled={busy}>Preview template</button> : <>
        <button className="zf-btn" type="button" disabled={busy} onClick={() => void confirm()}>Deploy exactly this</button>
        <button className="zf-btn zf-btn-ghost" type="button" onClick={() => setPreview(null)}>Change source</button></>}
    </div>
  </form>
}

function LibraryImport() {
  const [repo, setRepo] = useState('')
  const [commit, setCommit] = useState('')
  const [path, setPath] = useState('')
  const [prefix, setPrefix] = useState('')
  const [preview, setPreview] = useState<LibraryPreview | null>(null)
  const [error, setError] = useState('')
  const [done, setDone] = useState('')
  const [busy, setBusy] = useState(false)
  const body = () => ({ repo: repo.trim(), commit: commit.trim(), ...(path.trim() ? { path: path.trim() } : {}), ...(prefix.trim() ? { prefix: prefix.trim() } : {}) })

  async function review(e: React.FormEvent) {
    e.preventDefault()
    setDone('')
    const problem = sourceProblem(repo, commit)
    if (problem) return setError(problem)
    setBusy(true); setError('')
    try {
      const r = await importSkillLibrary(body())
      if ('preview' in r) setPreview(r.library); else setError('The server imported without a preview. Check the skills list.')
    } catch (err) { setError(formatUserError(err)) } finally { setBusy(false) }
  }
  async function confirm() {
    if (!preview) return
    setBusy(true); setError('')
    try {
      await importSkillLibrary({ ...body(), confirm: preview.digest })
      setDone(`Imported ${preview.skills.length} skills from commit ${preview.commit.slice(0, 12)}.`)
      setPreview(null)
    } catch (err) { setError(formatUserError(err)) } finally { setBusy(false) }
  }
  const blocked = preview ? summariseLibrary(preview).blocked : false
  return <form className="glass-panel ic-box" onSubmit={review} aria-label="Import a skill library">
    <h2>Skill library</h2>
    <Source repo={repo} setRepo={setRepo} commit={commit} setCommit={setCommit} path={path} setPath={setPath} locked={!!preview}>
      <label>Prefix for skill names (optional)<input className="sn-input" value={prefix} onChange={e => setPrefix(e.target.value)} readOnly={!!preview} /></label>
    </Source>
    {error && <p role="alert">{error}</p>}
    {done && <p role="status">{done}</p>}
    {preview && <LibraryReview l={preview} />}
    <div className="ic-actions">
      {!preview ? <button className="zf-btn" type="submit" disabled={busy}>Preview library</button> : <>
        <button className="zf-btn" type="button" disabled={busy || blocked} onClick={() => void confirm()}>Import exactly this</button>
        <button className="zf-btn zf-btn-ghost" type="button" onClick={() => setPreview(null)}>Change source</button></>}
    </div>
  </form>
}

export default function ImportCenter() {
  const { user } = useAuth()
  const [tab, setTab] = useState<'template' | 'library'>('template')
  return <div className="ic space-y-5">
    <header>
      <h1 className="sn-page-title">Import</h1>
      <p className="sn-page-sub">Bring in an agent template or a skill library from a public GitHub repository. You always see what it grants first, and
        what you confirm is exactly what was previewed: the commit is pinned and its digest must match.</p>
    </header>
    {user?.role !== 'admin' ? <Notice tone="error">Importing needs an administrator.</Notice> : <>
      <Notice tone="error">Fetching from GitHub is off unless the runtime was started with ZYVOR_AGENT_TEMPLATE_FETCH=1. If it is off, the preview says so.</Notice>
      <Segmented label="Import" value={tab} onChange={setTab} options={[{ value: 'template', label: 'Agent template' }, { value: 'library', label: 'Skill library' }]} />
      {tab === 'template' ? <TemplateImport /> : <LibraryImport />}
    </>}
  </div>
}
