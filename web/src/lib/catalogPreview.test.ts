// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { expect, it } from 'vitest'
import { previewCatalog } from './catalogPreview'
import { catalog } from './marketplace'

const run = (id:string, data:unknown) => JSON.parse(previewCatalog(id, JSON.stringify(data)))
it.each(catalog)('executes the actual $id module locally with its sample', item => {
  expect(JSON.parse(previewCatalog(item.id,item.sample))).toBeTruthy()
})

it('rejects unsafe file selection and large or malformed input without echoing it', () => {
  expect(() => previewCatalog('../catalog/latency','1')).toThrow('Unknown')
  expect(() => previewCatalog('gpu-queue','界'.repeat(12000))).toThrow('32 KiB')
  expect(() => previewCatalog('tenant-meter','private')).toThrow('Check input')
})

it('separates GPU fragmentation and exhausted capacity', () => {
  expect(run('gpu-queue',{free:[2,2],requests:[3,5,2]}).jobs).toEqual([
    {position:1,wait:'fragmented'},{position:2,wait:'capacity'},{position:3,host:1},
  ])
})
it('packs migration waves with both capacity and count limits', () => {
  expect(run('migration-waves',{sizesGiB:[60,40,10,110],throughputGiBPerHour:50,windowHours:2,parallel:2}))
    .toMatchObject({oversized:[4],waves:[{positions:[1,2]},{positions:[3]}]})
})
it('separates blocked disruption budgets from stale observations', () => {
  const items = [0,1,2].map(i => ({metadata:{generation:1},status:{observedGeneration:i===2?0:1,disruptionsAllowed:i}}))
  expect(run('disruption',{items})).toMatchObject({blocked:1,unknown:1})
})
it('requires a tested restore and enough time to roll back', () => {
  const point = {age:5,restore:10,verify:5,rollback:15,tested:true}
  expect(run('restore-window',{rpo:10,rto:15,window:30,points:[{...point,age:1,tested:false},point]}).preferred).toBe(2)
  expect(run('restore-window',{rpo:10,rto:15,window:29,points:[point]}).preferred).toBeNull()
})
it('withholds small-sample network conclusions and marks expired grants', () => {
  const flows = {allowed:2,denied:1}
  expect(run('flow-drift',{previous:flows,current:flows,minEvents:5,increasePoints:5}).state).toBe('insufficient')
  expect(run('access-review',{asOf:1,grants:[{owner:true,active:true,reviewed:true,expires:1}]}).review[0].issues).toEqual(['expired'])
})
it('uses whole minor units and rejects overflow', () => {
  const plan = {baseMinor:100,included:10,extraMinor:5,usage:[1,20]}
  expect(run('tenant-meter',plan).totalMinor).toBe(250)
  expect(() => run('tenant-meter',{...plan,extraMinor:Number.MAX_SAFE_INTEGER})).toThrow()
})
it('reserves capacity before assigning spare VM slots', () => {
  const host = {cpu:10,memoryMiB:100,usedCpu:4,usedMiB:20}
  expect(run('vm-headroom',{hosts:[host,host],guest:{cpu:2,memoryMiB:20},reservePercent:20}))
    .toEqual({slots:[2,2],total:4,remainingSpareAfterLargestHostLoss:2})
})
