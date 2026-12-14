// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import type { Schedule, ScheduleBounds } from '../api/agentGateway'

const minute = 60_000
const day = 1440 * minute

function unsigned(raw: string) {
  if (!/^\+?\d+$/.test(raw) || Number(raw) > 4294967295) throw new Error('Use unsigned integers in cron fields.')
  return Number(raw)
}

function field(spec: string, low: number, high: number) {
  if (spec.length > 64) throw new Error('Each cron field allows 64 characters.')
  const values = new Set<number>()
  for (const part of spec.split(',')) {
    const [span, stepText = '1', ...rest] = part.split('/')
    const step = unsigned(stepText)
    if (!step || rest.length) throw new Error('Use one positive step per cron range.')
    const [first, last = first, ...extra] = span.split('-')
    const start = span === '*' ? low : unsigned(first)
    const end = span === '*' ? high : unsigned(last)
    if (extra.length || start > end || start < low || end > high) {
      throw new Error('Expected an ascending range within ' + low + '–' + high + '.')
    }
    for (let i = start; i <= end; i += step) values.add(i)
  }
  return [...values].sort((a,b) => a - b)
}

// Mirror agent-runtime/src/schedules.rs. Both calendar fields must match.
function calendar(cron: string) {
  const parts = cron.trim().split(/\s+/)
  if (parts.length !== 5) throw new Error('Enter minute, hour, day, month and weekday in UTC.')
  const minutes = field(parts[0], 0, 59)
  const hours = field(parts[1], 0, 23)
  const dates = field(parts[2], 1, 31)
  const months = field(parts[3], 1, 12)
  const weekdays = field(parts[4], 0, 7)
  return {minutes,hours,dates,months,weekdays}
}

function* slotsBetween(cron:string, first:number, end:number) {
  const {minutes,hours,dates,months,weekdays} = calendar(cron)
  for (let base=Math.floor(first/day)*day;base<end;base+=day) {
    const date = new Date(base)
    const dow = date.getUTCDay()
    if (!dates.includes(date.getUTCDate()) || !months.includes(date.getUTCMonth()+1)) continue
    if (!weekdays.includes(dow) && !(dow===0 && weekdays.includes(7))) continue
    for (const h of hours) for (const m of minutes) {
      const at = base+(h*60+m)*minute
      if (at>=first && at<end) yield at
    }
  }
}

export function cronWindow(cron:string, first:number, end:number) {
  return [...slotsBetween(cron,first,end)]
}

export function forecast(cron: string, now: number) {
  const next: number[] = []
  const first = Math.floor(now / minute) * minute + minute
  let week = 0
  for (const at of slotsBetween(cron,first,first+day*366)) {
    if (next.length < 5) next.push(at)
    if (at < first + 7 * day) week++
    else if (next.length===5) break
  }
  if (!next.length) throw new Error('No UTC match within 366 days.')
  return { next, week }
}

export const limits = {
  max_runs: 'Maximum runs',
  max_duration_secs: 'Lifetime in seconds',
  max_cost: 'Spend threshold in USD',
  max_no_progress: 'Consecutive runs without progress',
}
export type Fields = Record<keyof ScheduleBounds, string>
export const defaults: Fields = { max_runs: '10', max_duration_secs: '', max_cost: '', max_no_progress: '' }

export function boundsFor(fields: Fields) {
  const bounds: ScheduleBounds = {}
  for (const key of Object.keys(limits) as (keyof Fields)[]) {
    const raw = fields[key].trim()
    if (!raw) continue
    const n = Number(raw)
    const valid = key === 'max_cost' ? /^(?:\d+\.?\d*|\.\d+)$/.test(raw) && Number.isFinite(n)
      : /^\d+$/.test(raw) && Number.isSafeInteger(n) && (key === 'max_duration_secs' || n <= 4294967295)
    if (!valid || n <= 0) throw new Error('Check the value for ' + limits[key] + '.')
    bounds[key] = n
  }
  if (!Object.keys(bounds).length) throw new Error('Choose at least one stop condition for this planner.')
  return bounds
}

export function plan(cron: string, fields: Fields, input: string, now: number) {
  try {
    const { next, week } = forecast(cron, now)
    const bounds = boundsFor(fields)
    if (bounds.max_duration_secs && next[0] - now >= bounds.max_duration_secs * 1000) {
      throw new Error('Lifetime ends before or at the first scheduled start.')
    }
    const payload: unknown = input.trim() ? JSON.parse(input, (_, value) => {
      if (typeof value === 'number' && (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)))) {
        throw new Error('Use strings for out-of-range numbers.')
      }
      return value
    }) : null
    return { next, week, bounds, input: payload }
  } catch (e) {
    return { error: e instanceof SyntaxError ? 'Enter valid JSON input.' : e instanceof Error ? e.message : 'Invalid schedule.' }
  }
}

export function collisions(agent: string, next: number[], schedules: Schedule[]) {
  return schedules.filter(s => s.enabled !== false && s.agent === agent && s.next_run_at
    && next.includes(Date.parse(s.next_run_at)))
}
