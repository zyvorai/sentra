// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import type { ThreadMessage, Thread } from '../api/agentGateway'
import { PAGE_SIZE, readPage } from './transcript'
import { filterThreads, sortThreads } from './threads'

export const MAX_MESSAGES = 5000
export const MAX_BYTES = 4*1024*1024
export const CHUNK = 10
const encoder = new TextEncoder()

export interface Scan {
  thread:string
  rows:ThreadMessage[]
  cursors:number[]
  bytes:number
  state:'more'|'complete'|'size'|'count'
}

export function emptyScan(thread:string):Scan {
  return {thread,rows:[],cursors:[0],bytes:0,state:'more'}
}

// Validate a complete response before committing its cursor. A retry starts
// from the last committed page and never splices an invalid response into it.
export function appendPage(scan:Scan, items:ThreadMessage[]):Scan {
  if (scan.state !== 'more') throw new Error('Scan already finished')
  const after = scan.cursors[scan.cursors.length-1]
  if (items.length > PAGE_SIZE+1 || items.some(m =>
    !['user','assistant','system'].includes(m.role) || typeof m.text !== 'string' ||
    (m.session_id != null && typeof m.session_id !== 'string'))) throw new Error('Invalid messages')
  const page = readPage(items,after,scan.thread)
  const rows = [...scan.rows]
  let bytes = scan.bytes
  for (const m of page.rows) {
    const cost = encoder.encode(m.text).length
    if (bytes+cost>MAX_BYTES) return {...scan,rows,bytes,state:'size'}
    rows.push(m)
    bytes += cost
  }
  if (page.next === null) return {...scan,rows,bytes,state:'complete'}
  if (rows.length>=MAX_MESSAGES) return {...scan,rows,bytes,state:'count'}
  return {...scan,rows,bytes,cursors:[...scan.cursors,page.next]}
}

export async function scanChunk(start:Scan, signal:AbortSignal,
  fetchPage:(after:number,limit:number,signal:AbortSignal)=>Promise<ThreadMessage[]>,
  commit:(scan:Scan)=>void) {
  let current = start
  for (let i=0;i<CHUNK && current.state==='more';i++) {
    if (signal.aborted) return
    const after = current.cursors[current.cursors.length-1]
    const items = await fetchPage(after,PAGE_SIZE+1,signal)
    if (signal.aborted) return
    current = appendPage(current,items)
    commit(current)
  }
}

export function pageHistory(scan:Scan, seq:number) {
  const index = scan.rows.findIndex(m => m.seq === seq)
  return index < 0 ? null : scan.cursors.slice(0,Math.floor(index/PAGE_SIZE)+1)
}

export interface Turn {
  first:ThreadMessage
  last:ThreadMessage
  prompts:number
  reply?:ThreadMessage
  wait:number|null
}

export interface LinkedRun {
  id:string
  first:number
  last:number
  messages:number
  replies:number
}

// Consecutive user messages form a single request. System events do not
// terminate it. Measure the first assistant reply from the LAST user input.
export function analyzeMessages(rows:ThreadMessage[]) {
  const roles = {user:0,assistant:0,system:0}
  const runs = new Map<string,LinkedRun>()
  const turns:Turn[] = []
  let pending:Turn | undefined
  let unlinked = 0
  for (const m of rows) {
    roles[m.role]++
    if (m.session_id) {
      const run = runs.get(m.session_id) ?? {id:m.session_id,first:m.seq,last:m.seq,messages:0,replies:0}
      run.messages++
      run.last = m.seq
      if (m.role==='assistant') run.replies++
      runs.set(m.session_id,run)
    } else unlinked++
    if (m.role==='user') {
      if (!pending) {
        pending = {first:m,last:m,prompts:0,wait:null}
        turns.push(pending)
      }
      pending.last = m
      pending.prompts++
    } else if (m.role==='assistant' && pending) {
      const ms = Date.parse(m.created_at ?? '')-Date.parse(pending.last.created_at ?? '')
      pending.wait = Number.isFinite(ms) && ms>=0 ? ms : null
      pending.reply = m
      pending = undefined
    }
  }
  const waits = turns.flatMap(t => t.wait===null ? [] : [t.wait]).sort((a,b) => a-b)
  const percentile = (p:number) => waits[Math.ceil(waits.length*p)-1] ?? null
  return {
    roles,turns,runs:[...runs.values()],unlinked, samples:waits.length,
    median:percentile(.5),p95:percentile(.95),pending:!!pending,
  }
}

export function scanReport(scan:Scan) {
  const a = analyzeMessages(scan.rows)
  return {
    schema:'sentra.conversation-review.v1',coverage:scan.state,messages:scan.rows.length,
    roles:a.roles,unlinked:a.unlinked,requests:a.turns.length,
    noReplyInSample:a.pending,measured:a.samples,medianMs:a.median,p95Ms:a.p95,
    runs:a.runs.map((r,i) => ({number:i+1,messages:r.messages,replies:r.replies})),
  }
}

export function conversationList(threads:Thread[],query:string,agent:string,mode:string,order:string) {
  const rows = filterThreads(sortThreads(threads),query).filter(t => {
    if (agent && t.agent!==agent) return false
    if (mode==='serving') return !!t.session_id
    if (mode==='empty') return t.message_count===0
    if (mode==='long') return (t.message_count ?? 0)>PAGE_SIZE
    return true
  })
  if (order==='size') rows.sort((a,b) => (b.message_count ?? -1)-(a.message_count ?? -1))
  return rows
}
