// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useMemo, useState } from 'react'
import { auditFacts } from '../lib/knowledgeAudit'
import type { DocumentText } from '../lib/knowledge'

export default function KnowledgeAudit({ docs, focus }: { docs: DocumentText[]; focus: (title: string) => void }) {
  const today = new Date().toISOString().slice(0,10)
  const report = useMemo(() => auditFacts(docs, today), [docs, today])
  const [query, search] = useState('')
  const [limit, show] = useState(10)
  const matches = (s: string) => s.toLowerCase().includes(query.trim().toLowerCase())
  const source = (i: number) => <button key={i} className="auth-link" onClick={() => focus(docs[i].title)}>{docs[i].title}</button>
  const conflicts = report.conflicts.filter(([name]) => matches(name))
  const owners = [...report.owners].filter(([name]) => matches(name))
  const due = report.dates.filter(d => d.status !== 'Upcoming')
  const summary = { date: today, documents: docs.length, keys: report.keys, conflicts: report.conflicts.length,
    due: due.filter(d => d.status === 'Due').length, invalidDates: due.filter(d => d.status === 'Invalid').length,
    undated: report.undated.length, duplicateGroups: report.duplicates.length, skipped: report.skipped }
  if (!docs.length) return null
  return <details className="kb-panel glass-panel">
    <summary>Knowledge review · {summary.conflicts} conflicting keys · {due.length} dates to check</summary>
    <p>All local documents · {today} UTC. Add explicit lines like <code>Fact support.window: 24h</code>,
      <code> Owner: Support</code> and <code> Review-by: 2027-01-01</code>. Values are compared literally.
      Selecting a source scopes the passage search. Nothing is uploaded or removed.</p>
    <p>{summary.keys} keys · {summary.undated} undated documents · {summary.skipped} malformed or excess lines skipped</p>
    <input type="search" className="sn-input" aria-label="Filter fact keys and owners" placeholder="Filter keys and owners"
      value={query} onChange={e => { search(e.target.value); show(10) }}/>
    {conflicts.slice(0,limit).map(([name,facts]) => <details key={name}>
      <summary>{name} · {facts.length} claims</summary>
      {facts.map(f => <p key={f.source + ':' + f.line}>{source(f.source)} · line {f.line} · {f.value}</p>)}
    </details>)}
    <details><summary>Source owners ({owners.length})</summary>
      {owners.slice(0,limit).map(([owner, ids]) => <div key={owner}><strong>{owner}</strong>
        <div className="kb-line">{[...ids].map(source)}</div></div>)}
    </details>
    {Math.max(owners.length, conflicts.length) > limit && <button className="zf-btn" onClick={() => show(limit+10)}>Show more keys and owners</button>}
    <details><summary>Review dates and duplicates</summary>
      {due.map(d => <p key={d.source + ':' + d.line}>{d.status} · {source(d.source)} · {d.value}</p>)}
      {report.duplicates.map(group => <div className="kb-line" key={group[0]}>Identical text {group.map(source)}</div>)}
    </details>
    <a className="auth-link" download="knowledge-counts.json" href={'data:application/json,' + encodeURIComponent(JSON.stringify(summary))}>Export counts without source text</a>
  </details>
}
