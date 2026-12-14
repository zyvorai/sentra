// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { expect, test } from 'vitest'
import type { Schedule } from '../api/agentGateway'
import { alternatives, contributors, project, report, scenario, simulate } from './scheduleCapacity'
import { cronWindow } from './schedulePlan'

const first = Date.UTC(2026,11,13)
const now = first-1000
const minute = 60000
const options = scenario('6','15','1','0.10')!
const schedule = (id:string, patch:Partial<Schedule>={}):Schedule => ({
  id,agent:'private-agent',cron:'0 * * * *',user_id:'private-user',enabled:true,
  runs:0,accumulated_cost:0,consecutive_no_progress:0,started_at:new Date(first).toISOString(),...patch,
})

test('accepts bounded whole minutes and exact microdollars',() => {
  expect(options.cost).toBe(100000)
  expect(scenario('6','1','1','')?.cost).toBeNull()
  expect(scenario('6','1','1','0')?.cost).toBe(0)
  for (const n of ['0','1.5','1441','2e2']) expect(scenario('24',n,'3','')).toBeNull()
  expect(scenario('6','1','0','')).toBeNull()
  expect(scenario('11','1','1','')).toBeNull()
  expect(scenario('6','1','1','0.0000001')).toBeNull()
})

test('uses a half-open window with UTC day and weekday constraints',() => {
  expect(cronWindow('0 0 13 * 7',first,first+minute)).toEqual([first])
  expect(cronWindow('0 0 13 * 1',first,first+minute)).toEqual([])
  expect(cronWindow('0 * * * *',first,first+60*minute)).toEqual([first])
})

test('moving a competing schedule by one runtime removes all overlap',() => {
  const rows = [schedule('a'),schedule('b')]
  const result = simulate(rows,now,options,'b',15)
  expect(result.baseline).toMatchObject({peak:2,over:90,total:12,cost:1200000})
  expect(result.trial).toMatchObject({peak:1,over:0,total:12})
  expect(result.baseline.periods).toHaveLength(6)
  expect(contributors(result.rows,result.baseline.periods[0],15)).toHaveLength(2)
  expect(rows[1].cron).toBe('0 * * * *')
})

test('a schedule serializes its own work and skips ticks through delayed dispatch',() => {
  const s = schedule('a',{cron:'*/5 * * * *'})
  const result = simulate([s],now,options,'',0)
  expect(result.baseline).toMatchObject({peak:1,total:24,over:0})
  expect(result.rows[0].starts.slice(0,3)).toEqual([first,first+15*minute,first+30*minute])
  expect(result.rows[0].delayed).toBe(23)
  expect(result.rows[0].coalesced).toBe(46)
})

test('bounds stop future dispatch at exact run and lifetime boundaries',() => {
  const capped = project(schedule('a',{runs:3,bounds:{max_runs:5}}),first,options)
  expect(capped.starts).toHaveLength(2)
  expect(capped.stopped).toBe('runs')
  const timed = project(schedule('b',{bounds:{max_duration_secs:3600}}),first,options)
  expect(timed.starts).toEqual([first])
  expect(timed.stopped).toBe('lifetime')
})

test('cost threshold checks before dispatch and allows the last run to cross it',() => {
  const s = schedule('a',{accumulated_cost:.1,bounds:{max_cost:.25}})
  expect(project(s,first,options).starts).toHaveLength(2)
  expect(project(s,first,{...options,cost:null}).starts).toHaveLength(6)
  expect(project({...s,accumulated_cost:.25},first,options).reason).toBe('cost')
})

test('distinguishes stopped, unforecastable and invalid schedules',() => {
  const reason = (p:Partial<Schedule>) => project(schedule('s',p),first,options).reason
  expect(reason({enabled:false})).toBe('disabled')
  expect(reason({stopped_reason:'private'})).toBe('disabled')
  expect(reason({cron:'invalid'})).toBe('invalid')
  expect(reason({bounds:{max_no_progress:2},consecutive_no_progress:2})).toBe('progress')
  expect(reason({bounds:{max_duration_secs:60},started_at:undefined})).toBe('missing')
  expect(reason({bounds:{max_runs:2},runs:undefined})).toBe('missing')
})

test('respects a reported next start and reveals shifts beyond the horizon',() => {
  const s = schedule('one',{next_run_at:new Date(first+300*minute).toISOString()})
  const result = simulate([s],now,options,'one',60)
  expect(result.baseline.total).toBe(1)
  expect(result.trial.total).toBe(0)
  expect(result.adjusted[0].reason).toBe('outside')
})

test('negative shifts can bring a later occurrence into the horizon',() => {
  const result = simulate([schedule('a',{cron:'0 6 * * *'})],now,options,'a',-30)
  expect(result.baseline.total).toBe(0)
  expect(result.adjusted[0].starts).toEqual([first+330*minute])
})

test('continuous overload is merged across hours and clipped at the window end',() => {
  const result = simulate([schedule('a'),schedule('b')],now,{...options,duration:60},'',0)
  expect(result.baseline.periods).toEqual([{start:first,end:first+360*minute,peak:2}])
  expect(result.baseline.hourly.every(h => h.over===60)).toBe(true)
})

test('report uses ordinals and excludes identifying schedule data',() => {
  const result = simulate([schedule('private-id')],now,options,'private-id',5)
  const value = report(result,options,'private-id',5)
  expect(value.schedules[0].shifted).toBe(true)
  expect(JSON.stringify(value)).not.toMatch(/private|cron|2026|\* \*/)
})

test('refuses oversized simulations instead of silently truncating',() => {
  expect(() => simulate(Array.from({length:101},(_,i) => schedule(String(i))),now,options,'',0)).toThrow()
})

test('offset search retains workload, improves pressure and has stable tie breaks',() => {
  const rows = [schedule('a'),schedule('b')]
  const model = simulate(rows,now,options,'b',0)
  const choices = alternatives(model,options,'b')
  expect(choices[0]).toEqual({offset:-15,over:0,peak:1})
  for (const c of choices) {
    const {trial} = simulate(rows,now,options,'b',c.offset)
    expect(trial.total).toBe(model.baseline.total)
    expect(trial.over).toBeLessThan(model.baseline.over)
    expect(trial.peak).toBeLessThanOrEqual(model.baseline.peak)
  }
})

test('an offset cannot remove the only start to improve the apparent outcome',() => {
  const rows = ['a','b'].map(id => schedule(id,{cron:'0 0 * * *'}))
  const model = simulate(rows,now,options,'a',0)
  const choices = alternatives(model,options,'a')
  expect(choices.length).toBeGreaterThan(0)
  expect(choices.every(c => c.offset>0)).toBe(true)
  expect(alternatives(model,options,'absent')).toEqual([])
})
