// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useRef, useState } from 'react'
import type { AgentRecord } from '../api/agents'
import { type Draft, pinChanges } from '../lib/swarmBuilder'
import { readTeamFile } from '../lib/swarmImport'

export function PinReview({ draft, inventory, change }: {
  draft: Draft
  inventory: AgentRecord[]
  change: (draft: Draft) => void
}) {
  const changes = pinChanges(draft, inventory)
  if (!changes.length) return null
  return <section className="space-y-3">
    <h3 className="font-semibold">Review changed deployments · {changes.length}</h3>
    <p>Check each new digest against an approved build. Accepting a pin only edits this draft.
      Use a new run ID after changing deployments.</p>
    {changes.map(({ name, saved, live }) => <div className="space-y-1" key={name}>
      <h4 className="font-semibold break-all">{name}</h4>
      <p>Saved <code className="break-all">{saved}</code></p>
      <p>Deployed <code className="break-all">{live}</code></p>
      <button className="zf-btn zf-btn-ghost" onClick={() => change({ ...draft,
        savedPins: { ...draft.savedPins, [name]: live } })}>Use deployed digest for {name}</button>
    </div>)}
  </section>
}

export function ImportPreview({ draft, inventory }: { draft: Draft; inventory: AgentRecord[] }) {
  const mode = draft.council ? 'Council' : draft.verification ? 'Verified dispatch' :
    draft.dispatch ? 'Dispatch' : 'Conversation'
  const missing = draft.members.filter(name => inventory.filter(a => a.name === name).length !== 1)
  return <div className="space-y-2">
    <p>{mode} · Leader {draft.leader} · {draft.members.length} agents · {draft.edges.length} routes</p>
    <p className="break-all">Participants · {draft.members.join(', ')}</p>
    {draft.verification && <p>Full task and assignment shared with {draft.verification.reviewers.join(', ')}</p>}
    {inventory.length ? <>
      <p>Changed digests · {pinChanges(draft, inventory).length}</p>
      {!!missing.length && <p>Missing or ambiguous deployments · {missing.join(', ')}</p>}
    </> : <p>Load deployments to compare saved pins with the runtime.</p>}
    <p>Applying replaces the draft. Review routes, permissions and pins before downloading.</p>
  </div>
}

export default function SwarmImport({ inventory, apply }: {
  inventory: AgentRecord[]
  apply: (draft: Draft) => void
}) {
  const [preview, set] = useState<Draft>()
  const [busy, reading] = useState(false)
  const [failed, warn] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  async function load(file: File) {
    reading(true)
    warn(false)
    set(undefined)
    try {
      set(await readTeamFile(file))
    } catch {
      // Do not echo parser errors. They can contain arbitrary file excerpts.
      warn(true)
    } finally {
      reading(false)
    }
  }
  function clear() {
    set(undefined)
    warn(false)
    if (input.current) input.current.value = ''
  }
  return <details className="space-y-2">
    <summary className="cursor-pointer">Import team.json</summary>
    <p>Choose a UTF-8 team file up to 128 KiB. The file stays in the browser.</p>
    <input ref={input} type="file" accept=".json,application/json" aria-label="Saved team configuration"
      className="max-w-full" disabled={busy} onChange={e => {
        const file = e.target.files?.[0]
        if (file) void load(file)
        else clear()
      }}/>
    {busy && <p role="status">Checking file…</p>}
    {failed && <p role="alert">Cannot import this team. Check its size, JSON fields, routes, roles and limits.</p>}
    {preview && <>
      <ImportPreview draft={preview} inventory={inventory}/>
      <button className="zf-btn zf-btn-primary" onClick={() => { apply(preview); clear() }}>Replace draft with saved team</button>
    </>}
    {(failed || preview) && <button className="zf-btn zf-btn-ghost" onClick={clear}>Discard file</button>}
  </details>
}
