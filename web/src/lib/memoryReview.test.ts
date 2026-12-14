// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { expect, test } from 'vitest'
import type { MemoryEntry } from '../api/agentGateway'
import {
  applyPins, byteLength, defaults, duplicateIndex, expiry, initialForm, matches,
  prepare, previewContext, selectEntries,
} from './memoryReview'

const now = Date.UTC(2026,0,1)
const time = (ms:number) => new Date(now+ms).toISOString()
const entry = (id:string, fields:Partial<MemoryEntry> = {}):MemoryEntry =>
  ({id,text:id,created_at:time(-1000),...fields})

test('counts UTF-8 bytes after trimming and preserves line breaks', () => {
  const form = initialForm()
  expect(byteLength('😀')).toBe(4)
  expect(prepare({...form,text:' 😀\n好 '})).toEqual({create:{text:'😀\n好',kind:'note',pinned:false}})
  expect(prepare({...form,text:'😀'.repeat(500)})).toHaveProperty('create')
  expect(prepare({...form,text:'😀'.repeat(501)})).toHaveProperty('error')
  for (const text of [' ','a\tb','x\u0000y','a\u0085b']) expect(prepare({...form,text})).toHaveProperty('error')
})

test('only changed fields are sent and provenance cannot be overwritten', () => {
  const item = entry('a',{pinned:true,tainted:true,source:{session_id:'s'},expires_at:time(100)})
  const form = initialForm(item)
  expect(prepare(form,item)).toHaveProperty('error')
  expect(prepare({...form,text:' revised '},item)).toEqual({patch:{text:'revised'}})
  expect(prepare({...form,expiry:'none',pinned:false},item)).toEqual({patch:{expires_in_days:null,pinned:false}})
  expect(prepare({...form,expiry:'set',days:'3650'},item)).toEqual({patch:{expires_in_days:3650}})
})

test('requires whole retention days within the runtime range', () => {
  const form = {...initialForm(),text:'abc',expiry:'set' as const}
  for (const days of ['','-1','0','3651','1.1','1e2']) expect(prepare({...form,days})).toHaveProperty('error')
  expect(prepare({...form,days:'1',kind:'preference'})).toMatchObject({create:{kind:'preference',expires_in_days:1}})
})

test('expiry boundaries are inclusive and malformed timestamps remain distinct', () => {
  expect(expiry(entry('a'),now)).toBe('none')
  expect(expiry(entry('a',{expires_at:'bad'}),now)).toBe('unknown')
  expect(expiry(entry('a',{expires_at:time(0)}),now)).toBe('expired')
  expect(expiry(entry('a',{expires_at:time(604800000)}),now)).toBe('soon')
  expect(expiry(entry('a',{expires_at:time(604800001)}),now)).toBe('later')
})

test('priority precedes freshness and expiry excludes even pinned items', () => {
  const rows = [entry('old'),entry('pin',{pinned:true}),entry('new',{updated_at:time(-1)}),
    entry('gone',{pinned:true,expires_at:time(-1)}),entry('bad',{expires_at:'bad'})]
  expect(previewContext(rows,true,now).included.map(e => e.id)).toEqual(['pin','new','old'])
  expect(previewContext(rows,false,now)).toMatchObject({bytes:0,included:[],excluded:5})
  expect(rows[0].id).toBe('old')
})

test('stops at the first oversized note instead of filling gaps', () => {
  const rows = [entry('a',{text:'😀'.repeat(500)}),entry('b',{text:'x'.repeat(2000)}),
    entry('c',{text:'a'.repeat(97)}),entry('d')]
  expect(previewContext(rows,true,now)).toMatchObject({bytes:4000,stop:'Byte limit',excluded:2})
  rows[2].text = 'a'.repeat(96)
  expect(previewContext(rows,true,now)).toMatchObject({bytes:4096,excluded:1})
})

test('context is capped at twenty entries', () => {
  const rows = Array.from({length:21},(_,i) => entry(String(i)))
  expect(previewContext(rows,true,now)).toMatchObject({excluded:1,stop:'Entry limit'})
})

test('matching text ignores case, spacing and canonical composition without merging records', () => {
  const rows = [entry('a',{text:' Café  time'}),entry('b',{text:'CAFE\u0301\ntime',tainted:true}),entry('c')]
  const index = duplicateIndex(rows)
  expect(matches(index,rows[0].text,'a')).toEqual([rows[1]])
  expect(selectEntries(rows,{...defaults,mode:'duplicates'},now,new Set(),index)).toEqual(rows.slice(0,2))
})

test('combines filters and sorts by earliest expiry with indefinite entries last', () => {
  const rows = [entry('a',{text:'Hello',origin:'agent',kind:'note'}),entry('b',{expires_at:time(20)}),
    entry('c',{text:'HELLO world',origin:'agent',kind:'note',expires_at:time(10)})]
  const selected = selectEntries(rows,{...defaults,order:'expiry',query:'hello',kind:'note',origin:'agent'},
    now,new Set(),duplicateIndex(rows))
  expect(selected.map(e => e.id)).toEqual(['c','a'])
})

test('pin batch skips unchanged rows and continues after individual failures', async () => {
  const calls:string[] = []
  const result = await applyPins([entry('a'),entry('b',{pinned:true}),entry('c')],true,async id => {
    calls.push(id)
    if (id==='a') throw new Error('fixture')
  })
  expect(calls).toEqual(['a','c'])
  expect(result).toEqual({saved:1,failed:['a']})
})
