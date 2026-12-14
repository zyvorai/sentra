// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import type { MemoryDraft, MemoryEntry, MemoryKind, MemoryPatch } from '../api/agentGateway'

export const byteLength = (text:string) => new TextEncoder().encode(text).length
const DAY = 86400000
export const limits = { bytes:2000, active:200, proposed:50, context:20, contextBytes:4096 }

export type Form = {
  text:string
  kind:MemoryKind
  pinned:boolean
  expiry:'keep'|'none'|'set'
  days:string
}

export function initialForm(entry?:MemoryEntry):Form {
  return {
    text:entry?.text ?? '', kind:entry?.kind ?? 'note', pinned:!!entry?.pinned,
    expiry:entry ? 'keep' : 'none', days:'30',
  }
}

export function prepare(form:Form, entry?:MemoryEntry):
  {error:string} | {create:MemoryDraft} | {patch:MemoryPatch} {
  const text = form.text.trim()
  if (!text) return {error:'Enter a nonempty memory.'}
  if (byteLength(text)>limits.bytes) return {error:'Shorten this memory to 2,000 UTF-8 bytes.'}
  if ([...text].some(c => c !== '\n' && /\p{Cc}/u.test(c))) return {error:'Remove control characters such as tabs.'}
  const days = Number(form.days)
  if (form.expiry === 'set' && (!/^\d+$/.test(form.days) || days<1 || days>3650))
    return {error:'Choose 1 to 3,650 whole days.'}
  if (!entry) {
    const create:MemoryDraft = {text,kind:form.kind,pinned:form.pinned}
    if (form.expiry === 'set') create.expires_in_days = days
    return {create}
  }
  const patch:MemoryPatch = {}
  if (text !== entry.text) patch.text = text
  if (form.pinned !== !!entry.pinned) patch.pinned = form.pinned
  if (form.expiry === 'set') patch.expires_in_days = days
  if (form.expiry === 'none' && entry.expires_at) patch.expires_in_days = null
  return Object.keys(patch).length ? {patch} : {error:'No changes yet.'}
}

export function expiry(entry:MemoryEntry, now:number) {
  if (!entry.expires_at) return 'none'
  const end = Date.parse(entry.expires_at)
  if (!Number.isFinite(end)) return 'unknown'
  if (end <= now) return 'expired'
  return end <= now+7*DAY ? 'soon' : 'later'
}

const stamp = (e:MemoryEntry) => Date.parse(e.updated_at || e.created_at || '') || 0

// Match the runtime's ordered prefix. A large entry stops selection even
// if there are smaller entries after it. Time precision in JS is milliseconds.
export function previewContext(kept:MemoryEntry[], enabled:boolean, now:number) {
  const ordered = kept.filter(e => !['expired','unknown'].includes(expiry(e,now)))
    .sort((a,b) => Number(!!b.pinned)-Number(!!a.pinned) || stamp(b)-stamp(a))
  const included:MemoryEntry[] = []
  let bytes = 0
  let stop = enabled ? '' : 'Memory is off'
  if (enabled) for (const entry of ordered) {
    const cost = byteLength(entry.text)
    if (included.length === limits.context) { stop = 'Entry limit'; break }
    if (bytes+cost > limits.contextBytes) { stop = 'Byte limit'; break }
    included.push(entry)
    bytes += cost
  }
  return {included,bytes,stop,excluded:kept.length-included.length}
}

const normalize = (text:string) => text.normalize('NFC').trim().replace(/\s+/gu,' ').toLowerCase()

export function duplicateIndex(entries:MemoryEntry[]) {
  const groups = new Map<string,MemoryEntry[]>()
  for (const entry of entries) {
    const key = normalize(entry.text)
    if (!key) continue
    const group = groups.get(key) ?? []
    group.push(entry)
    groups.set(key,group)
  }
  return groups
}

export function matches(index:ReturnType<typeof duplicateIndex>, text:string, except?:string) {
  return (index.get(normalize(text)) ?? []).filter(e => e.id !== except)
}

export const filters = {
  all:'All remembered', pinned:'Pinned', unpinned:'Unpinned', soon:'Expires within 7 days',
  indefinite:'No expiry', flagged:'Untrusted source', duplicates:'Matching text',
  included:'In context preview', omitted:'Outside context preview',
}

export interface Criteria {
  query:string
  mode:keyof typeof filters
  kind:string
  origin:string
  order:'pinned'|'updated'|'expiry'|'size'
}

export const defaults:Criteria = {query:'',mode:'all',kind:'',origin:'',order:'pinned'}

export function selectEntries(entries:MemoryEntry[], options:Criteria, now:number,
  included:Set<string>, index:ReturnType<typeof duplicateIndex>) {
  const query = normalize(options.query)
  const deadline = (e:MemoryEntry) => {
    const time = Date.parse(e.expires_at ?? '')
    return Number.isFinite(time) ? time : Infinity
  }
  return entries.filter(e => {
    if (options.kind && e.kind !== options.kind) return false
    if (options.origin && e.origin !== options.origin) return false
    if (!normalize(e.text).includes(query)) return false
    switch (options.mode) {
      case 'pinned': return !!e.pinned
      case 'unpinned': return !e.pinned
      case 'soon': return expiry(e,now) === 'soon'
      case 'indefinite': return expiry(e,now) === 'none'
      case 'flagged': return !!e.tainted
      case 'duplicates': return matches(index,e.text,e.id).length>0
      case 'included': return included.has(e.id)
      case 'omitted': return !included.has(e.id)
      default: return true
    }
  }).sort((a,b) => {
    switch (options.order) {
      case 'size': return byteLength(b.text)-byteLength(a.text)
      case 'expiry': return deadline(a)-deadline(b) || stamp(b)-stamp(a)
      case 'updated': return stamp(b)-stamp(a)
      default: return Number(!!b.pinned)-Number(!!a.pinned) || stamp(b)-stamp(a)
    }
  })
}

export async function applyPins(entries:MemoryEntry[], pinned:boolean,
  update:(id:string,value:boolean)=>Promise<unknown>) {
  const failed:string[] = []
  let saved = 0
  for (const e of entries) {
    if (!!e.pinned === pinned) continue
    try {
      await update(e.id,pinned)
      saved++
    } catch {
      failed.push(e.id)
    }
  }
  return {saved,failed}
}
