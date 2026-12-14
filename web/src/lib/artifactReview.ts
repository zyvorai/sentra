// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import type { ArtifactDiff, ArtifactItem, DiffLine } from '../api/agents'

const DAY = 86400000
const norm = (value:string) => value.normalize('NFKC').toLowerCase()
const encoder = new TextEncoder()
export const retentionLabels = {
  today:'Within 24 hours', week:'In 1–7 days', later:'After 7 days',
  none:'No expiry reported', invalid:'Invalid expiry', expired:'Expired',
}

export function retention(item:ArtifactItem, now:number) {
  if (item.expires_at==null) return 'none'
  const left = Date.parse(item.expires_at)-now
  if (!Number.isFinite(left)) return 'invalid'
  if (left<=0) return 'expired'
  if (left<=DAY) return 'today'
  if (left<=7*DAY) return 'week'
  return 'later'
}

export function inventory(items:ArtifactItem[], now:number) {
  const ids = new Set<string>()
  const rows = []
  for (const item of items) {
    if (!item.id || ids.has(item.id)) throw new Error('Invalid artifact identity')
    ids.add(item.id)
    const state = retention(item,now)
    if (state==='expired') continue
    const size = typeof item.body==='string' ? encoder.encode(item.body).length : null
    rows.push({item,state,size,created:Date.parse(item.created_at)} as const)
  }
  return rows
}

export type Row = ReturnType<typeof inventory>[number]
export const initialFilters = {
  query:'',agent:'',kind:'',useCase:'',expiry:'',source:'',order:'newest',body:false,
}

export function selectArtifacts(rows:Row[], filters:typeof initialFilters) {
  const q = norm(filters.query.trim())
  const visible = rows.filter(({item:a,state}) => {
    if (filters.agent && a.agent!==filters.agent) return false
    if (filters.kind && a.kind!==filters.kind) return false
    if (filters.useCase && a.metadata?.demo!==filters.useCase) return false
    if (filters.expiry && state!==filters.expiry) return false
    if (filters.source==='linked' && !a.session_id) return false
    if (filters.source==='missing' && a.session_id) return false
    if (!q) return true
    return [a.title,a.agent,a.kind,a.session_id,a.goal_id,a.metadata?.demo,filters.body?a.body:null]
      .some(v => typeof v==='string' && norm(v).includes(q))
  })
  const expiry = (r:Row) => Date.parse(r.item.expires_at ?? '')
  const finite = (n:number,fallback:number) => Number.isFinite(n)?n:fallback
  return visible.sort((a,b) => {
    const tie = a.item.id.localeCompare(b.item.id)
    switch (filters.order) {
      case 'size': return (b.size ?? -1)-(a.size ?? -1) || tie
      case 'expiry': return finite(expiry(a),Infinity)-finite(expiry(b),Infinity) || tie
      case 'oldest': return finite(a.created,Infinity)-finite(b.created,Infinity) || tie
      default: return finite(b.created,-Infinity)-finite(a.created,-Infinity) || tie
    }
  })
}

// A repeated title is a comparison candidate, not a claim about lineage.
// Never infer a relationship across agents, kinds or use cases.
export function predecessors(rows:Row[]) {
  const previous = new Map<string,Row>()
  const pairs = new Map<string,Row>()
  for (const row of [...rows].sort((a,b) =>
    (Number.isFinite(a.created)?a.created:Infinity)-(Number.isFinite(b.created)?b.created:Infinity) ||
    a.item.id.localeCompare(b.item.id))) {
    const {item:a} = row
    if (!a.agent || !a.title.trim() || !Number.isFinite(row.created)) continue
    const key = JSON.stringify([a.agent,a.kind,a.metadata?.demo ?? null,a.title])
    const prior = previous.get(key)
    if (prior && prior.created<row.created) pairs.set(a.id,prior)
    previous.set(key,row)
  }
  return pairs
}

export function summarizeArtifacts(rows:Row[]) {
  const states = {today:0,week:0,later:0,none:0,invalid:0}
  const runs = new Set<string>()
  let unlinked = 0, bytes = 0, unknown = 0
  for (const row of rows) {
    states[row.state]++
    if (row.item.session_id) runs.add(row.item.session_id)
    else unlinked++
    if (row.size===null) unknown++
    else bytes+=row.size
  }
  return {count:rows.length,states,runs:runs.size,unlinked,bytes,unknown}
}

export interface NumberedLine extends DiffLine {
  index:number
  left:number|null
  right:number|null
  block:number|null
}

export function numberDiff(diff:ArtifactDiff, a:string, b:string) {
  if (a===b || diff.a.id!==a || diff.b.id!==b || diff.lines.length>4000)
    throw new Error('Unexpected comparison')
  let left=0, right=0, blocks=0
  const summary = {added:0,removed:0,unchanged:0}
  const lines = diff.lines.map(({op,line},index):NumberedLine => {
    if (typeof line!=='string' || !['add','del','same'].includes(op)) throw new Error('Invalid diff row')
    if (op!=='same' && (!index || diff.lines[index-1].op==='same')) blocks++
    if (op==='add') summary.added++
    else if (op==='del') summary.removed++
    else summary.unchanged++
    return {
      index,op,line,left:op==='add'?null:++left,right:op==='del'?null:++right,
      block:op==='same'?null:blocks,
    }
  })
  if (summary.added!==diff.summary.added || summary.removed!==diff.summary.removed ||
      summary.unchanged!==diff.summary.unchanged) throw new Error('Unexpected comparison totals')
  return {lines,blocks,summary}
}

export function diffView(lines:NumberedLine[], mode:string, query:string, context:number) {
  const q = norm(query.trim())
  const matches = new Set<number>()
  const shown = new Set<number>()
  for (const row of lines) {
    if (mode==='changed' && row.op==='same') continue
    if ((mode==='add' || mode==='del') && row.op!==mode) continue
    if (q && !norm(row.line).includes(q)) continue
    matches.add(row.index)
    for (let i=Math.max(0,row.index-context);i<=Math.min(lines.length-1,row.index+context);i++) shown.add(i)
  }
  return {matches,rows:lines.filter(r => shown.has(r.index))}
}

export function artifactReport(rows:Row[],comparison?:ReturnType<typeof numberDiff>) {
  return {
    schema:'sentra.artifact-review.v1',inventory:summarizeArtifacts(rows),
    comparison:comparison ? {blocks:comparison.blocks,...comparison.summary} : null,
  }
}
