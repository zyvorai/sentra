// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { expect, it, vi } from 'vitest'
import type { AgentRecord } from '../api/agents'
import { answerText, captureFrame, roundtable } from './roundtable'

const team = ['lead','ops','test'].map(name => ({name,version:'a'.repeat(12),digest_sha256:'a'.repeat(64)} as AgentRecord))
const make = (question:string) => roundtable(team,'room',question,[],'')
it('addresses only the named seat and preserves its original role', () => {
  const receipts = make('@ops check the plan')
  expect(receipts).toHaveLength(1)
  expect(receipts[0].request).toMatchObject({agent:'ops',start_policy:'cold-only',
    input:{question:'check the plan',perspective:'Challenge assumptions and identify risks',excerpts:[]}})
  expect(receipts[0].request.input).not.toHaveProperty('image')
  expect(() => make('@missing question')).toThrow()
  expect(() => make('@ops')).toThrow()
})
it('copies only reviewed excerpt fields and creates distinct pinned requests', () => {
  const excerpt = {speaker:'ops',text:' share ',secret:'omit'}
  const tickets = roundtable(team,'room','question',[excerpt],'data:image/jpeg;base64,YQ==')
  expect(new Set(tickets.map(t => t.request.request_id)).size).toBe(3)
  expect(JSON.stringify(tickets)).not.toContain('omit')
  expect(tickets[0].request.input).toMatchObject({image:'data:image/jpeg;base64,YQ==',excerpts:[{speaker:'ops',text:'share'}]})
  expect(() => roundtable(team,'room','x',Array(7).fill(excerpt),'')).toThrow()
  expect(() => roundtable(team,'room','x',[],'data:text/html;base64,YQ==')).toThrow()
})
it('limits answer format and lengths', () => {
  expect(answerText({final:'ok'})).toBe('ok')
  expect(() => answerText({message:'not final'})).toThrow()
  expect(() => answerText('界'.repeat(6000))).toThrow()
  expect(() => make('界'.repeat(1400))).toThrow()
})
it('releases all display tracks on playback failure', async () => {
  const stop = vi.fn()
  vi.stubGlobal('navigator',{mediaDevices:{getDisplayMedia:async () => ({getTracks:() => [{stop},{stop}]})}})
  vi.stubGlobal('document',{createElement:() => ({play:async () => { throw Error('blocked') }})})
  try {
    await expect(captureFrame(new AbortController().signal)).rejects.toThrow('blocked')
    expect(stop).toHaveBeenCalledTimes(2)
  } finally { vi.unstubAllGlobals() }
})
