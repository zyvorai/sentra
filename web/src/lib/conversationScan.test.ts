// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { expect, test } from 'vitest'
import type { ThreadMessage } from '../api/agentGateway'
import {
  analyzeMessages, appendPage, conversationList, emptyScan, MAX_BYTES, pageHistory, scanChunk, scanReport,
} from './conversationScan'

function message(seq:number,role:ThreadMessage['role']='user',ms=seq*1000):ThreadMessage {
  return {
    id:'private-'+seq,thread_id:'private-thread',text:'private-text',role,seq,
    created_at:new Date(ms).toISOString(),session_id:'private-run',
  }
}
const start = () => emptyScan('private-thread')
const page = (after:number,count:number) => Array.from({length:count},(_,i) => message(after+2*(i+1)))

test('uses server sequence cursors and does not double-count lookahead', () => {
  const scan = appendPage(start(),page(0,101))
  expect(scan.rows).toHaveLength(100)
  expect(scan.cursors).toEqual([0,200])
  const end = appendPage(scan,page(200,100))
  expect(end.state).toBe('complete')
  expect(pageHistory(end,200)).toEqual([0])
  expect(pageHistory(end,202)).toEqual([0,200])
  expect(pageHistory(end,201)).toBeNull()
  expect(end.rows).toHaveLength(200)
})

test('rejects invalid lookahead, wrong thread, repeated cursor and malformed message shapes', () => {
  const base = appendPage(start(),page(0,101))
  expect(() => appendPage(base,[message(200)])).toThrow()
  expect(() => appendPage(base,[...page(200,100),{...message(402),thread_id:'another'}])).toThrow()
  expect(() => appendPage(base,page(200,102))).toThrow()
  expect(() => appendPage(base,[{...message(202),text:null} as unknown as ThreadMessage])).toThrow()
  expect(base.cursors).toEqual([0,200])
})

test('measures UTF-8 and preserves the prefix up to the byte cap', () => {
  const scan = appendPage({...start(),bytes:MAX_BYTES-4},[
    {...message(1),text:'😀'},message(2),{...message(3),text:''},
  ])
  expect(scan.bytes).toBe(MAX_BYTES)
  expect(scan.state).toBe('size')
  expect(scan.rows).toHaveLength(1)
})

test('pauses every thousand and stops after five thousand with evidence of more',async () => {
  let scan = start()
  const signal = new AbortController().signal
  const next = () => scanChunk(scan,signal,async (after,limit) => page(after,limit),s => {scan=s})
  await next()
  expect(scan.rows).toHaveLength(1000)
  expect(scan.state).toBe('more')
  for (let i=0;i<4;i++) await next()
  expect(scan.rows).toHaveLength(5000)
  expect(scan.state).toBe('count')
})

test('cancellation discards a late response without advancing the cursor',async () => {
  const c = new AbortController()
  let scan = start()
  await scanChunk(scan,c.signal,async (after,limit) => {
    if (after) c.abort()
    return page(after,limit)
  },s => {scan=s})
  expect(scan.rows).toHaveLength(100)
  expect(scan.state).toBe('more')
})

test('retry uses the last verified cursor', async () => {
  let scan = start()
  const signal = new AbortController().signal
  await expect(scanChunk(scan,signal,async (after,limit) => {
    if (after) throw new Error('offline')
    return page(after,limit)
  },s => {scan=s})).rejects.toThrow()
  await scanChunk(scan,signal,async after => page(after,1),s => {scan=s})
  expect(scan.rows.at(-1)?.seq).toBe(202)
  expect(scan.state).toBe('complete')
})

test('groups repeated prompts across system events and ignores later assistant continuations', () => {
  const analysis = analyzeMessages([
    message(1,'assistant'),message(2),message(3,'system'),message(4),
    message(5,'assistant'),message(6,'assistant'),message(7),
  ])
  expect(analysis.turns).toHaveLength(2)
  expect(analysis.turns[0]).toMatchObject({prompts:2,wait:1000,reply:{seq:5}})
  expect(analysis.pending).toBe(true)
  expect(analysis.roles).toEqual({user:3,assistant:3,system:1})
})

test('unusable timing is not zero and measured zero is retained', () => {
  const result = analyzeMessages([message(1),message(2,'assistant',0),message(3),
    {...message(4,'assistant'),created_at:'invalid'},message(5),message(6,'assistant',5000)])
  expect(result.samples).toBe(1)
  expect(result.median).toBe(0)
  expect(result.turns.map(t => t.wait)).toEqual([null,null,0])
  expect(analyzeMessages([]).p95).toBeNull()
})

test('groups nonadjacent runs and omits message data and identifiers from the summary', () => {
  const scan = appendPage(start(),[message(10),{...message(12),session_id:null},
    {...message(13,'system'),session_id:'private-second'},message(14,'assistant')])
  const summary = scanReport(scan)
  expect(summary.runs).toEqual([{number:1,messages:2,replies:1},{number:2,messages:1,replies:0}])
  expect(summary.unlinked).toBe(1)
  expect(JSON.stringify(summary)).not.toMatch(/private|1970|session_id|thread_id/)
})

test('distinguishes empty conversations from missing counts and combines list filters', () => {
  const base = {agent:'alpha',user_id:'owner'}
  const threads = [{...base,id:'1'},{...base,id:'2',message_count:0},
    {...base,id:'3',message_count:101,session_id:'active'}]
  expect(conversationList(threads,'','','empty','recent')).toEqual([threads[1]])
  expect(conversationList(threads,'owner','alpha','long','size')).toEqual([threads[2]])
  expect(conversationList(threads,'','','serving','recent')).toEqual([threads[2]])
  expect(conversationList(threads,'','','','size').map(t => t.id)).toEqual(['3','2','1'])
})
