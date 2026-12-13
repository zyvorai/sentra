// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { hasSlot, layers, type DeploymentLimits, type Plan } from './studio'

export interface Estimate {
  seconds: string
  usd: string
}

export const defaultEstimate: Estimate = { seconds: '60', usd: '' }

export interface Slot {
  id: string
  agent: string
  start: number
  end: number
  wait: number
  status: 'success' | 'failed' | 'skipped'
  costMicros: number | null
  blockedBy: string[]
}

function estimate(id: string, input: Estimate) {
  const seconds = Number(input.seconds)
  if (!/^\d+$/.test(input.seconds) || seconds < 1 || seconds > 86400) {
    throw new Error(id + ' needs a duration of 1–86,400 whole seconds.')
  }
  const price = input.usd.trim()
  if (!price) return { seconds, costMicros: null }
  if (!/^(?:\d+|\d*\.\d{1,6})$/.test(price) || Number(price) > 1000000) {
    throw new Error(id + ' needs a cost from 0 to 1,000,000 USD with up to six decimals, or leave it blank.')
  }
  return { seconds, costMicros: Math.round(Number(price) * 1000000) }
}

// Advance a virtual clock to each completion. At equal times, release every
// finished slot before scanning ready steps in the live monitor's order.
export function simulate(plan: Plan, limits: DeploymentLimits, estimates: ReadonlyMap<string, Estimate>, failure = '') {
  const order = layers(plan.steps).flat()
  if (!order.length || order.length !== plan.steps.length || !Number.isInteger(plan.concurrency)
      || plan.concurrency < 1 || plan.concurrency > 8) throw new Error('Check dependencies and parallel limit.')
  if (failure && !order.some(s => s.id === failure)) throw new Error('Choose a failure step in this workflow.')
  const schedule = new Map<string, Slot>()
  let clock = 0
  let peak = 0
  while (schedule.size < order.length) {
    const running = [...schedule.values()].filter(s => s.end > clock)
    const active = running.map(s => s.agent)
    let next = Math.min(...running.map(s => s.end))
    for (const step of order) {
      if (schedule.has(step.id)) continue
      const parents = step.needs.map(id => schedule.get(id))
      const blockedBy = parents.flatMap(p => p && p.end <= clock && p.status !== 'success' ? [p.id] : [])
      const base = { id: step.id, agent: step.agent, start: clock, blockedBy }
      if (blockedBy.length) {
        schedule.set(step.id, { ...base, end: clock, status: 'skipped', wait: 0, costMicros: 0 })
        continue
      }
      if (parents.some(p => !p || p.end > clock)) continue
      if (!hasSlot(step.agent, active, plan.concurrency, limits)) continue
      const { seconds, costMicros } = estimate(step.id, estimates.get(step.id) ?? defaultEstimate)
      const end = clock + seconds
      const wait = clock - Math.max(0, ...parents.map(p => p!.end))
      schedule.set(step.id, {
        ...base, end, wait, costMicros, status: failure === step.id ? 'failed' : 'success',
      })
      active.push(step.agent)
      peak = Math.max(peak, active.length)
      next = Math.min(next, end)
    }
    if (!Number.isFinite(next) && schedule.size < order.length) throw new Error('No deployment slots available.')
    clock = next
  }
  const slots = [...schedule.values()]
  const skipped = slots.filter(s => s.status === 'skipped').length
  const missing = slots.filter(s => s.costMicros === null).length
  return {
    parallel: plan.concurrency, peak, slots, skipped, sessions: slots.length - skipped,
    duration: Math.max(...slots.map(s => s.end)),
    wait: slots.reduce((sum, s) => sum + s.wait, 0),
    missing, usd: missing ? null : slots.reduce((sum,s) => sum + (s.costMicros ?? 0), 0) / 1000000,
  }
}

export function compareLimits(plan: Plan, limits: DeploymentLimits, estimates: ReadonlyMap<string, Estimate>, failure = '') {
  const scenarios = Array.from({ length: 8 }, (_,i) =>
    simulate({ ...plan, concurrency: i + 1 }, limits, estimates, failure))
  const fastest = scenarios.reduce((best, s) => s.duration < best.duration ? s : best)
  return { scenarios, fastest, current: scenarios[plan.concurrency - 1] }
}

export type Simulation = ReturnType<typeof simulate>

export function rehearsalReport(result: Simulation) {
  return {
    schema: 'sentra.studio-rehearsal.v1', simulated: true,
    parallel: result.parallel, peak: result.peak, elapsedSeconds: result.duration,
    sessions: result.sessions, skipped: result.skipped, estimatedUsd: result.usd,
    steps: result.slots.map(s => ({
      id: s.id, agent: s.agent, outcome: s.status, blockedBy: s.blockedBy,
      startSeconds: s.start, endSeconds: s.end, waitingSeconds: s.wait,
      estimatedUsd: s.costMicros === null ? null : s.costMicros / 1000000,
    })),
  }
}
