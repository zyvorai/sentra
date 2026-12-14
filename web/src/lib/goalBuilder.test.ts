// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { expect, test } from 'vitest'
import type { Goal } from '../api/agentGateway'
import { blank, copyGoal, decodeTemplate, encodeTemplate, inspect, rearrange, step, templates } from './goalBuilder'
import { position, queueReport, queueRows } from './goalQueue'

const draft = {...blank(),title:' Test ',agent:' demo ',steps:[step('Collect'),step('Review','','Confirm')]}
const goal:Goal = {
  title:'private-title',agent:'private-agent',id:'private-id',description:'private-text',
  status:'open',autorun:true,plan:[
    {title:'First',status:'skipped'},
    {title:'Second',status:'pending',attempts:2,detail:'private-history',input:{private:true},session_id:'private-run',
      requires_approval:true,approval_reason:'Check',next_attempt_at:new Date(1000).toISOString()},
  ],
}

test('all starters produce inactive ordered plans with approval checkpoints', () => {
  for (const template of templates) {
    const result = inspect({...draft,...template})
    expect(result.request).toMatchObject({agent:'demo',autorun:false,max_attempts:3})
    expect(result.approvals).toBeGreaterThan(0)
    expect(result.sessions).toBe(3*template.steps.length)
  }
})

test('layout changes preserve step input and do not mutate the source', () => {
  const steps = [step('first'),{...step('second'),input:'false'}]
  const copy = rearrange(steps,1,'duplicate')
  expect(copy[1]).not.toBe(copy[2])
  expect(rearrange(copy,1,'up')[0].input).toBe('false')
  expect(rearrange(copy,1,'remove')).toEqual(steps)
  expect(rearrange(steps,0,'up')).toBe(steps)
  expect(steps).toHaveLength(2)
})

test('enforces plan and attempt bounds', () => {
  for (const attempts of ['0','11','1.5','']) expect(inspect({...draft,attempts}).request).toBeNull()
  expect(inspect({...draft,steps:[]}).request).toBeNull()
  const steps = Array.from({length:20},(_,i) => step(String(i)))
  expect(rearrange(steps,0,'duplicate')).toHaveLength(20)
  expect(inspect({...draft,steps,attempts:'10'}).sessions).toBe(200)
  expect(inspect({...draft,steps:[...steps,step('extra')]}).request).toBeNull()
})

test('counts characters in reasons and serialized UTF-8 bytes in inputs', () => {
  const check = (reason:string,input:string) => inspect({...draft,steps:[{...step('a','',reason),input}]}).request
  expect(check('😀'.repeat(240),JSON.stringify('é'.repeat(8191)))).not.toBeNull()
  expect(check('😀'.repeat(241),'')).toBeNull()
  expect(check('',JSON.stringify('é'.repeat(8192)))).toBeNull()
})

test('rejects malformed or lossy numbers and preserves false, zero and objects', () => {
  const value = (input:string) => inspect({...draft,steps:[{...step('a'),input}]}).request
  for (const input of ['null','{','1e309','9007199254740993']) expect(value(input)).toBeNull()
  for (const input of ['false','0','{"a":1}']) expect(value(input)?.plan[0].input).toEqual(JSON.parse(input))
})

test('copies authored fields without previous execution state', () => {
  const copied = copyGoal(goal)
  expect(copied.steps[1]).toMatchObject({approval:true,reason:'Check',input:''})
  expect(JSON.stringify(copied)).not.toMatch(/private-run|private-history|next_attempt_at|private-id/)
  expect(inspect(copied).request?.autorun).toBe(false)
})

test('template round trip strips inputs and inactive reasons', () => {
  const raw = encodeTemplate({...draft,steps:[{...step('a'),reason:'secret',input:'"private"'}]})
  expect(raw).not.toMatch(/private|secret/)
  expect(decodeTemplate(raw).steps[0]).toEqual(step('a'))
})

test('rejects unknown template properties and nested execution controls', () => {
  const base = JSON.parse(encodeTemplate(draft))
  for (const patch of [{autorun:true},{user_id:'another'},{steps:[{...base.steps[0],input:'unsafe'}]}])
    expect(() => decodeTemplate(JSON.stringify({...base,...patch}))).toThrow()
})

test('queue skips completed steps and recognizes the exact retry boundary', () => {
  expect(position(goal,999)).toMatchObject({queue:'waiting',index:1,skipped:1,remaining:1})
  expect(position(goal,1000).queue).toBe('due')
  expect(position({...goal,autorun:false},2000).queue).toBe('manual')
  expect(position({...goal,status:'cancelled'},2000).queue).toBe('closed')
})

test('distinguishes approval, rejection, failed attempts and malformed retry data', () => {
  for (const reason of ['approval','failure','rejected'])
    expect(position({...goal,plan:[{title:'x',status:'blocked',blocked_on:reason}]},0).queue).toBe(reason)
  expect(position({...goal,plan:[{title:'x',status:'pending',next_attempt_at:'bad'}]},0).queue).toBe('invalid')
})

test('orders eligible retries before missing timestamps and strips identity from reports', () => {
  const rows = [position({...goal,autorun:false},0),position(goal,0)]
  expect(queueRows(rows,'','','retry')[0].queue).toBe('waiting')
  expect(queueRows(rows,'manual',goal.agent,'')).toEqual([rows[0]])
  expect(JSON.stringify(queueReport(rows))).not.toContain('private')
})
