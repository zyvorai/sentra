// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import type { Schedule } from '../api/agentGateway'
import { cronWindow } from './schedulePlan'

const minute = 60000
export const maxSchedules = 100
export const reasons = {
  disabled:'Disabled or stopped',invalid:'Invalid cron',missing:'Missing bound data',
  runs:'Run limit reached',cost:'Cost limit reached',progress:'No-progress limit reached',
  lifetime:'Lifetime reached',outside:'No start in window',projected:'Projected',
}

export interface Scenario {
  hours:number
  duration:number
  capacity:number
  cost:number | null
}

export function scenario(hours:string,duration:string,capacity:string,cost:string):Scenario | null {
  if (!['6','24','72','168'].includes(hours)) return null
  if (!/^\d+$/.test(duration) || +duration<1 || +duration>1440) return null
  if (!/^\d+$/.test(capacity) || +capacity<1 || +capacity>100000) return null
  if (cost && !/^\d{1,6}(\.\d{1,6})?$/.test(cost)) return null
  return {hours:+hours,duration:+duration,capacity:+capacity,cost:cost ? Math.round(+cost*1e6) : null}
}

type Reason = keyof typeof reasons
interface Projection {
  schedule:Schedule
  reason:Reason
  starts:number[]
  delayed:number
  coalesced:number
  stopped:Reason|null
}

export function project(s:Schedule,first:number,options:Scenario,shift=0):Projection {
  const result:Projection = {schedule:s,reason:'outside',starts:[],delayed:0,coalesced:0,stopped:null}
  const skip = (reason:Reason) => ({...result,reason})
  if (s.enabled===false || s.stopped_reason) return skip('disabled')
  const b = s.bounds ?? {}
  const end = first+options.hours*60*minute
  const origin = Date.parse(s.started_at ?? '')
  const deadline = b.max_duration_secs==null ? Infinity : origin+b.max_duration_secs*1000
  if (b.max_duration_secs!=null && !Number.isFinite(deadline)) return skip('missing')
  if (deadline<=first) return skip('lifetime')
  if (b.max_runs!=null && s.runs==null) return skip('missing')
  if (b.max_cost!=null && s.accumulated_cost==null) return skip('missing')
  if (b.max_no_progress!=null && s.consecutive_no_progress==null) return skip('missing')
  if (b.max_no_progress!=null && s.consecutive_no_progress!>=b.max_no_progress) return skip('progress')
  const remaining = b.max_runs==null ? Infinity : b.max_runs-s.runs!
  const budget = b.max_cost==null ? Infinity : Math.round((b.max_cost-s.accumulated_cost!)*1e6)
  if (remaining<=0) return skip('runs')
  if (budget<=0) return skip('cost')
  const offset = shift*minute
  let slots:number[]
  try {
    slots = cronWindow(s.cron,first-offset,end-offset)
  } catch {
    return skip('invalid')
  }
  const next = Date.parse(s.next_run_at ?? '')
  let free = first
  for (const slot of slots) {
    if (Number.isFinite(next) && slot<next) continue
    const scheduled = slot+offset
    // After a delayed start the runtime calculates the next cron match
    // strictly after dispatch. Skip every elapsed tick through that minute.
    if (result.starts.length && scheduled<=result.starts[result.starts.length-1]) {
      result.coalesced++
      continue
    }
    const dispatch = Math.max(scheduled,free)
    if (dispatch>=end) break
    const count = result.starts.length
    if (count>=remaining) { result.stopped='runs'; break }
    if (dispatch>=deadline) { result.stopped='lifetime'; break }
    if (options.cost!==null && count*options.cost>=budget) { result.stopped='cost'; break }
    if (dispatch>scheduled) result.delayed++
    result.starts.push(dispatch)
    free = dispatch+options.duration*minute
  }
  result.reason = result.starts.length ? 'projected' : result.stopped ?? 'outside'
  return result
}

export interface Period {
  start:number
  end:number
  peak:number
}

export function pressure(rows:Projection[],first:number,options:Scenario) {
  const length = options.hours*60
  const delta = new Int32Array(length+1)
  const hourly = Array.from({length:options.hours},(_,i) => ({
    at:first+i*60*minute,starts:0,peak:0,over:0,
  }))
  let total = 0
  for (const row of rows) for (const at of row.starts) {
    const index = (at-first)/minute
    delta[index]++
    delta[Math.min(length,index+options.duration)]--
    hourly[Math.floor(index/60)].starts++
    total++
  }
  const periods:Period[] = []
  let peak = 0, active = 0, over = 0
  for (let i=0;i<length;i++) {
    active+=delta[i]
    const hour = hourly[Math.floor(i/60)]
    hour.peak = Math.max(hour.peak,active)
    peak = Math.max(peak,active)
    if (active<=options.capacity) continue
    over++
    hour.over++
    const at = first+i*minute
    const last = periods.at(-1)
    if (last?.end===at) {
      last.end+=minute
      last.peak = Math.max(last.peak,active)
    } else periods.push({start:at,end:at+minute,peak:active})
  }
  return {peak,over,total,periods,hourly,cost:options.cost===null ? null : options.cost*total}
}

export function simulate(schedules:Schedule[],now:number,options:Scenario,target:string,shift:number) {
  if (schedules.length>maxSchedules) throw new Error('Too many schedules')
  const first = (Math.floor(now/minute)+1)*minute
  const rows = schedules.map(s => project(s,first,options))
  const adjusted = rows.map(row => row.schedule.id===target && shift ? project(row.schedule,first,options,shift) : row)
  return {first,rows,adjusted,baseline:pressure(rows,first,options),trial:pressure(adjusted,first,options)}
}

export function contributors(rows:Projection[],period:Period,duration:number) {
  return rows.filter(r => r.starts.some(at => at<period.end && at+duration*minute>period.start))
}

export function report(result:ReturnType<typeof simulate>,options:Scenario,target:string,shift:number) {
  const counts = (s:ReturnType<typeof pressure>) => ({
    peak:s.peak,overMinutes:s.over,starts:s.total,costMicroUsd:s.cost,
    intervals:s.periods.length,hours:s.hourly.map(({starts,peak,over}) => ({starts,peak,over})),
  })
  return {
    schema:'sentra.schedule-capacity.v1',hours:options.hours,durationMinutes:options.duration,
    capacity:options.capacity,costPerRunMicroUsd:options.cost,shiftMinutes:target ? shift : 0,
    baseline:counts(result.baseline),trial:counts(result.trial),
    schedules:result.adjusted.map((row,i) => ({
      number:i+1,shifted:row.schedule.id===target && shift!==0,reason:row.reason,stopped:row.stopped,
      before:result.rows[i].starts.length,after:row.starts.length,delayed:row.delayed,coalesced:row.coalesced,
    })),
  }
}

export const offsets = [-120,-60,-30,-15,-10,-5,-1,0,1,5,10,15,30,60,120]

// Search on demand. Reject apparent improvements that drop a run or trade
// fewer minutes over capacity for a higher peak (and vice versa).
export function alternatives(model:ReturnType<typeof simulate>,options:Scenario,target:string) {
  const index = model.rows.findIndex(r => r.schedule.id===target)
  const base = model.baseline
  if (index<0 || !base.over || !model.rows[index].starts.length) return []
  const rows = [...model.rows]
  const suggestions = []
  for (const offset of offsets) {
    if (!offset) continue
    const candidate = project(model.rows[index].schedule,model.first,options,offset)
    if (candidate.starts.length!==model.rows[index].starts.length) continue
    rows[index] = candidate
    const {peak,over} = pressure(rows,model.first,options)
    if (peak>base.peak || over>base.over || (peak===base.peak && over===base.over)) continue
    suggestions.push({offset,peak,over})
  }
  return suggestions.sort((a,b) => a.over-b.over || a.peak-b.peak ||
    Math.abs(a.offset)-Math.abs(b.offset) || a.offset-b.offset)
}
