// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { expect, it } from 'vitest'
import type { ApprovalItem, SessionView } from '../api/agents'
import { canSteer, filterRows, relatedRows, reviewedInstruction, workspaceRows, type Sources } from './agentWorkspace'

const thread = { id: 'same', user_id: 'owner', agent: 'ops', title: 'Disk incident', session_id: 'run' }
const run: SessionView = {
  id: 'run', user_id: 'owner', agent: 'ops', agent_version: '1', sandbox_id: 'vm',
  status: 'running', created_at: '', updated_at: '', last_event_seq: 1,
}
const approval: ApprovalItem = {
  id: 'same', session_id: 'run', kind: 'export', status: 'pending', prompt: 'secret prompt', created_at: '2026-01-01',
}
const data: Sources = {
  sessions: [run], threads: [thread], approvals: [approval, { ...approval, id: 'old', status: 'approved' }],
  notes: [{ title: 'same', tags: ['lesson'], updated_at: '2026-03-01', links_in: 1, links_out: 0 }],
  goals: [{ id: 'same', agent: 'ops', title: 'Check disk', description: 'secret description',
    status: 'blocked', plan: [{ title: 'scan', session_id: 'run' }], autorun: false, updated_at: '2026-02-01' }],
}

it('orders attention first, keeps independent identifiers and ignores resolved approvals', () => {
  const rows = workspaceRows(data)
  expect(rows.map(r => r.kind)).toEqual(['goal', 'approval', 'note', 'conversation'])
  expect(new Set(rows.map(r => r.key)).size).toBe(4)
  expect(filterRows(rows, '', 'ops', '', true)).toHaveLength(2)
  expect(filterRows(rows, 'note', '', 'LESSON', false)).toHaveLength(1)
  expect(filterRows(rows, '', '', 'secret', false)).toEqual([])
  expect(filterRows(rows, 'conversation', 'ops', 'Disk', false)).toHaveLength(1)
})

it('links the exact run only and never guesses from an agent or a title', () => {
  const rows = workspaceRows({ ...data, threads: [thread, { ...thread, id: 'another', session_id: 'other' }] })
  expect(relatedRows(rows, rows[0]).map(r => r.key)).toEqual(['a:same', 't:same'])
  expect(relatedRows(rows, rows[2])).toEqual([])
})

it('keeps other sources available without runs and drops unverified conversation joins', () => {
  for (const sessions of [[], [{ ...run, user_id: 'other' }], [{ ...run, agent: 'changed' }]]) {
    const rows = workspaceRows({ ...data, sessions })
    expect(rows).toHaveLength(4)
    expect(relatedRows(rows, rows.find(r => r.kind === 'conversation')!)).toEqual([])
  }
  expect(workspaceRows({ ...data, sessions: [{ ...run, waiting: true }] })
    .find(r => r.kind === 'conversation')?.attention).toBe(true)
})

it('builds only a trimmed steering message for the reviewed conversation', () => {
  expect(reviewedInstruction(thread, thread, run, [{ ...approval, session_id: 'other' }], ' check logs '))
    .toEqual({ message: { instruction: 'check logs' } })
  expect(canSteer(thread, undefined, [])).toBe(false)
  expect(canSteer(thread, run, [approval])).toBe(false)
  expect(canSteer(thread, run, [{ ...approval, status: 'approved' }])).toBe(true)
})

it('refuses stale targets, ended or waiting runs, pending approvals and invalid input', () => {
  for (const patch of [{ id: 'other' }, { agent: 'other' }, { user_id: 'other' }, { session_id: 'other' }]) {
    expect(() => reviewedInstruction(thread, { ...thread, ...patch }, run, [], 'go')).toThrow()
  }
  for (const patch of [{ status: 'completed' }, { waiting: true }, { user_id: 'other' }, { id: 'other' }]) {
    expect(() => reviewedInstruction(thread, thread, { ...run, ...patch }, [], 'go')).toThrow()
  }
  expect(() => reviewedInstruction(thread, undefined, run, [], 'go')).toThrow()
  expect(() => reviewedInstruction(thread, thread, run, [approval], 'go')).toThrow()
  expect(() => reviewedInstruction(thread, thread, run, [], '   ')).toThrow()
  expect(() => reviewedInstruction(thread, thread, run, [], '界'.repeat(1366))).toThrow()
})
