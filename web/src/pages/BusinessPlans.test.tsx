// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import type { Goal } from '../api/agentGateway'
import { businessDraft, playbooks, reflection } from '../lib/businessPlans'
import { decodeTemplate, encodeTemplate, inspect } from '../lib/goalBuilder'
import BusinessPlans from './BusinessPlans'

const goal: Goal = {
  id: 'private-id', title: 'Past work', description: 'private-description',
  agent: 'private-agent', status: 'completed', autorun: false,
  plan: [
    { title: 'private-title', input: 'private-input', attempts: 2, last_error: 'private-error' },
    { title: 'private-step', detail: 'private-output', requires_approval: true },
  ],
}

it.each(playbooks)('prepares an inactive $area goal for independent steps', book => {
  const draft = businessDraft(book, 'reviewer', 'redacted-source', 'approved-lesson')!
  const result = inspect(draft)
  expect(result.errors).toEqual([])
  expect(result.request).toMatchObject({ autorun: false, max_attempts: 1, agent: 'reviewer' })
  expect(result.sessions).toBe(3)
  expect(result.request!.plan.map(s => s.requires_approval)).toEqual([false, false, true])
  result.request!.plan.forEach((s, i) => {
    expect(s.input).toMatchObject({ task: book.tasks[i], brief: 'redacted-source', reviewed_lesson: 'approved-lesson' })
  })
  const template = encodeTemplate(draft)
  expect(template).not.toMatch(/redacted-source|approved-lesson/)
  expect(decodeTemplate(template).steps.every(s => !s.input)).toBe(true)
})

it('allows drafting before agent selection, but prevents saving an unbound plan', () => {
  const draft = businessDraft(playbooks[0], '', 'brief', '')!
  expect(inspect(draft).request).toBeNull()
  expect(draft.steps.every(s => !Object.hasOwn(JSON.parse(s.input), 'reviewed_lesson'))).toBe(true)
})

it('validates encoded byte limits and escaped input size', () => {
  const make = (brief: string, lesson = '') => businessDraft(playbooks[1], 'agent', brief, lesson)
  expect(make('  ')).toBeNull()
  expect(make('x'.repeat(10000), 'x'.repeat(2000))).toBeTruthy()
  expect(make('☀'.repeat(3334))).toBeNull()
  expect(make('ok', '☀'.repeat(667))).toBeNull()
  expect(make('\u0001'.repeat(3000))).toBeNull()
})

it('uses counts and status without echoing past goal content', () => {
  const result = reflection(goal)
  expect(result).toMatchObject({ phase: 'done', retries: [1], approvals: 1 })
  expect(result?.suggestion).toContain('retry')
  expect(JSON.stringify(result)).not.toContain('private')
  expect(reflection({ ...goal, status: 'failed' })?.suggestion).toContain('stopping')
  expect(reflection({ ...goal, plan: [] })).toBeNull()
  expect(reflection({ ...goal, status: 'running' })).toBeNull()
})

it('renders the library without disclosing session details or loading notes on mount', () => {
  const html = renderToStaticMarkup(<BusinessPlans goals={[goal]} agent="" load={() => undefined}/>)
  for (const book of playbooks) expect(html).toContain(book.title)
  expect(html).toContain('Past work')
  expect(html).not.toMatch(/private-(input|description|step|error|output|agent)/)
  expect(html).toContain('List personal lessons')
})
