// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { expect, test } from 'vitest'
import type { ArtifactDiff, ArtifactItem } from '../api/agents'
import {
  artifactReport,diffView,initialFilters,inventory,numberDiff,predecessors,
  retention,selectArtifacts,summarizeArtifacts,
} from './artifactReview'

const day = 86400000
const date = (n:number) => new Date(n).toISOString()
const item = (id:string,t:number,patch:Partial<ArtifactItem>={}):ArtifactItem => ({
  id,created_at:date(t),agent:'private-agent',title:'private-title',kind:'text',
  session_id:'private-session',metadata:{demo:'private-demo'},body:'private-body',...patch,
})
const expiry = (n:number) => item('a',0,{expires_at:date(n)})
const diff:ArtifactDiff = {
  a:item('a',1),b:item('b',2),summary:{added:2,removed:1,unchanged:2},
  lines:[
    {op:'same',line:'first'},{op:'del',line:'private-old'},{op:'add',line:'private-new'},
    {op:'same',line:'context'},{op:'add',line:'private-last'},
  ],
}

test('expiration boundaries and malformed timestamps remain distinct',() => {
  expect(retention(expiry(0),0)).toBe('expired')
  expect(retention(expiry(day),0)).toBe('today')
  expect(retention(expiry(day+1),0)).toBe('week')
  expect(retention(expiry(7*day),0)).toBe('week')
  expect(retention(expiry(7*day+1),0)).toBe('later')
  expect(retention(item('a',0),0)).toBe('none')
  expect(retention(item('a',0,{expires_at:'bad'}),0)).toBe('invalid')
  expect(inventory([expiry(5)],5)).toEqual([])
})

test('refuses ambiguous identities',() => {
  expect(() => inventory([item('a',0),item('a',1)],0)).toThrow()
  expect(() => inventory([item('',0)],0)).toThrow()
})

test('counts UTF-8 bytes and distinct source runs without treating unavailable text as empty',() => {
  const rows = inventory([item('a',1,{body:'🙂'}),item('b',2,{body:''}),
    item('c',3,{body:undefined,session_id:null})],5)
  expect(summarizeArtifacts(rows)).toMatchObject({count:3,runs:1,bytes:4,unknown:1,unlinked:1})
})

test('keeps body matching opt-in and combines metadata filters',() => {
  const rows = inventory([item('a',0,{body:'ＣＡＦＥ'}),item('b',1,{agent:'other'})],5)
  const f = {...initialFilters,agent:'private-agent',query:'cafe',source:'linked'}
  expect(selectArtifacts(rows,f)).toEqual([])
  expect(selectArtifacts(rows,{...f,body:true})).toEqual([rows[0]])
  expect(selectArtifacts(rows,{...f,body:true,kind:'csv'})).toEqual([])
})

test('expiry and size sorts place missing data last and preserve input order',() => {
  const rows = inventory([item('z',0,{body:undefined}),item('a',0,{expires_at:date(1)})],0)
  for (const order of ['expiry','size']) expect(selectArtifacts(rows,{...initialFilters,order})[0]).toBe(rows[1])
  expect(rows[0].item.id).toBe('z')
})

test('same-title suggestions require an earlier date and the same agent, kind and use case',() => {
  const rows = inventory([item('later',10),item('early',1),item('other',2,{agent:'other'}),
    item('different',3,{kind:'csv'}),item('demo',4,{metadata:null}),item('bad',5,{created_at:'unknown'})],20)
  const pairs = predecessors(rows)
  expect(pairs.size).toBe(1)
  expect(pairs.get('later')?.item.id).toBe('early')
  expect(predecessors(inventory([item('1',0),item('2',0)],0)).size).toBe(0)
})

test('line numbering advances independently and groups adjacent edits',() => {
  const {lines,blocks} = numberDiff(diff,'a','b')
  expect(blocks).toBe(2)
  expect(lines.map(l => [l.left,l.right,l.block])).toEqual([
    [1,1,null],[2,null,1],[null,2,1],[3,3,null],[null,4,2],
  ])
})

test('rejects swapped IDs, mismatched totals and unexpected operations',() => {
  expect(() => numberDiff(diff,'b','a')).toThrow()
  expect(() => numberDiff({...diff,summary:{...diff.summary,added:0}},'a','b')).toThrow()
  expect(() => numberDiff({...diff,lines:[{op:'unknown',line:''} as never]},'a','b')).toThrow()
})

test('merges overlapping context ranges while counting only actual matches',() => {
  const {lines} = numberDiff(diff,'a','b')
  const view = diffView(lines,'add','PRIVATE',1)
  expect([...view.matches]).toEqual([2,4])
  expect(view.rows.map(l => l.index)).toEqual([1,2,3,4])
  expect(diffView(lines,'changed','context',0).rows).toHaveLength(0)
  expect(diffView(lines,'all','first',5).rows).toHaveLength(5)
})

test('reports exclude metadata, bodies, paths and individual lines',() => {
  const report = artifactReport(inventory([item('private-id',1)],2),numberDiff(diff,'a','b'))
  expect(report.comparison).toEqual({...diff.summary,blocks:2})
  expect(JSON.stringify(report)).not.toMatch(/private|1970|session_id/)
})
