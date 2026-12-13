// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { expect, test } from 'vitest'
import type { TraceStep } from './runTrace'
import { changeReport, describeChange, selectChanges } from './stepChanges'

const base: TraceStep = {
  key:'private-key', seq:1, action:'private-action', kind:'model', outcome:'ok',
  at:'private-time', subject:'private-subject', model:'private-model', durationMs:12, promptTokens:0,
}
function compare(b: Partial<TraceStep>, index=0) {
  return describeChange({kind:'same',a:base,b:{...base,...b}},index)
}

test('aligned steps can regress without a structural change', () => {
  expect(compare({outcome:'failed'}).flags).toMatchObject({changed:true,adverse:true,structure:false})
  expect(compare({}).flags.changed).toBe(false)
  expect(compare({outcome:'waiting'}).flags.adverse).toBe(false)
})
test('counts a new denial but excludes removals and previously failed steps', () => {
  const b: TraceStep = {...base,outcome:'denied'}
  expect(describeChange({kind:'only-b',b},0).flags.adverse).toBe(true)
  expect(describeChange({kind:'only-a',a:b},0).flags.adverse).toBe(false)
  expect(describeChange({kind:'same',a:{...base,outcome:'failed'},b},0).flags.adverse).toBe(false)
})
test('requires matching token coverage and keeps real zeros', () => {
  expect(compare({completionTokens:5}).tokens).toBeNull()
  expect(compare({promptTokens:undefined}).tokens).toBeNull()
  expect(compare({promptTokens:5}).tokens).toBe(5)
  expect(compare({durationMs:0}).latency).toBe(-12)
  expect(compare({durationMs:undefined}).latency).toBeNull()
})
test('sorts signed deltas with missing values last and keeps trace order for ties', () => {
  const rows = [undefined,0,15,15].map((durationMs,i) => compare({durationMs},i))
  expect(selectChanges(rows,'all','latency','').map(r => r.index)).toEqual([2,3,1,0])
  expect(selectChanges(rows,'slower','trace','')).toEqual(rows.slice(2))
  expect(rows[0].index).toBe(0)
})
test('searches both targets without exposing identifiers in reports', () => {
  const rows = [compare({model:'private-next',host:'private-host'})]
  for (const query of [' NEXT ','MODEL','host','subject','action']) {
    expect(selectChanges(rows,'target','trace',query)).toEqual(rows)
  }
  const report = changeReport(rows,true)
  expect(report.possiblyTruncated).toBe(true)
  expect(report.steps[0].targetChanged).toBe(true)
  expect(JSON.stringify(report)).not.toContain('private')
})
