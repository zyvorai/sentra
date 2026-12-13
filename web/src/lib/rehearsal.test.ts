// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { expect, it, vi } from 'vitest'
import { monitor, templates, type Plan, type Step } from './studio'
import { compareLimits, rehearsalReport, simulate } from './rehearsal'

const none = new Map()
const review = templates['Review in parallel']
const prices = new Map([
  ['review', { seconds: '90', usd: '0.1' }],
  ['tests', { seconds: '30', usd: '0.2' }],
  ['checklist', { seconds: '10', usd: '0.000001' }],
])
const step = (id: string, agent: string, needs: string[] = []): Step => ({ id, agent, needs, input: 'private task' })
const plan: Plan = {
  concurrency: 3,
  steps: [step('a','one'), step('b','one'), step('c','two'), step('join','three',['b','c'])],
}
const caps = new Map([['one', 1]])

it('waits for the longest prerequisite and adds prices at microdollar precision', () => {
  const result = simulate(review, none, prices)
  expect(result).toMatchObject({ duration: 100, peak: 2, sessions: 3, missing: 0, usd: .300001 })
  expect(result.slots.map(s => s.start)).toEqual([0,0,90])
})

it('compares all limits, breaking ties toward the smallest', () => {
  const { scenarios, current, fastest } = compareLimits(review, none, prices)
  expect(scenarios).toHaveLength(8)
  expect(scenarios[0]).toMatchObject({ duration: 130, peak: 1, wait: 90 })
  expect(current.parallel).toBe(2)
  expect(fastest.parallel).toBe(2)
  expect(current.duration).toBe(fastest.duration)
})

it('charges failed work, skips dependent tasks and finishes independent work', () => {
  const result = simulate(review, none, prices, 'tests')
  expect(result).toMatchObject({ duration: 90, usd: .3, skipped: 1, sessions: 2 })
  expect(result.slots[2]).toMatchObject({ status: 'skipped', blockedBy: ['tests'], start: 30, end: 30 })
})

it('skips transitive dependents even if the plan is in reverse order', () => {
  const chain = { concurrency: 1, steps: [step('c','a',['b']), step('b','a',['a']), step('a','a')] }
  const result = simulate(chain, none, none, 'a')
  expect(result).toMatchObject({ sessions: 1, skipped: 2, duration: 60, missing: 1, usd: null })
  expect(result.slots[2].blockedBy).toEqual(['b'])
})

it('accounts for a busy deployment while allowing unrelated work', () => {
  const result = simulate(plan, caps, none)
  expect(result.slots.map(s => [s.id,s.start])).toEqual([['a',0],['c',0],['b',60],['join',120]])
  expect(result).toMatchObject({ peak: 2, duration: 180, wait: 60 })
  expect(compareLimits(plan, caps, none).fastest.parallel).toBe(2)
})

it('releases all equal-time slots together', () => {
  const result = simulate({ concurrency: 2, steps: ['a','b','c','d'].map(id => step(id,'agent')) }, none, none)
  expect(result.slots.map(s => s.start)).toEqual([0,0,60,60])
  expect(result.wait).toBe(120)
})

it('distinguishes missing prices from an explicit zero', () => {
  const p = templates['Single task']
  expect(simulate(p, none, none).usd).toBeNull()
  expect(simulate(p, none, new Map([['task',{ seconds: '1', usd: '0' }]])).usd).toBe(0)
})

it('rejects invalid inputs and graphs without spinning', () => {
  for (const [seconds, usd] of [['0',''],['86401',''],['1.5',''],['2','-1'],['2','1e5'],['2','0.0000001']]) {
    expect(() => simulate(review, none, new Map([['tests',{ seconds,usd }]]))).toThrow()
  }
  expect(() => simulate(plan, none, none, 'gone')).toThrow()
  expect(() => simulate({ ...plan, steps: [step('a','ops',['a'])] }, none, none)).toThrow()
  expect(() => simulate(plan, new Map([['one',0]]), none)).toThrow()
})

it('exports outcomes and timings without any task inputs', () => {
  const report = rehearsalReport(simulate(plan, caps, none))
  expect(report.steps[2]).toMatchObject({ id: 'b', waitingSeconds: 60, estimatedUsd: null })
  expect(JSON.stringify(report)).not.toContain('private task')
})

it('enforces the same deployment cap in the live monitor across polls', async () => {
  const start = vi.fn(async (s: Step) => ({ id: s.id, status: 'running' }))
  const completed = new Set<string>()
  const read = async (id: string) => ({ status: completed.has(id) ? 'completed' : 'running' })
  const limits = new Map(caps)
  const control = monitor(plan, 'demo', { start, read, limits }, () => {})
  limits.clear()
  await control.tick()
  await control.tick()
  expect(start.mock.calls.map(([s]) => s.id)).toEqual(['a','c'])
  completed.add('a')
  await control.tick()
  expect(start.mock.calls.map(([s]) => s.id)).toEqual(['a','c','b'])
  completed.add('b')
  await control.tick()
  expect(start).toHaveBeenCalledTimes(3)
  completed.add('c')
  await control.tick()
  expect(start.mock.calls[3][0].id).toBe('join')
})

it('does not charge an active slot for immediate terminal responses', async () => {
  const start = vi.fn(async (s: Step) => ({ id: s.id, status: 'completed' }))
  const control = monitor(plan, 'done', { start, read: vi.fn(), limits: caps }, () => {})
  await control.tick()
  expect(start).toHaveBeenCalledTimes(4)
  expect(control.done()).toBe(true)
})
