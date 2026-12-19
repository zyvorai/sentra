// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import type { SessionView } from '../api/agents'
import { monitor } from '../lib/swarmMonitor'
import { comparable, compareRuns, compareVotes, comparisonCounts } from '../lib/swarmComparison'
import SwarmComparison, { Difference } from './SwarmComparison'

function conversation(id: string, worker = 'alpha', version = 'old', reply = false) {
  const turns = reply ? ['leader', worker, 'leader'] : ['leader', worker]
  const sessions = turns.map((agent, i) => ({
    id: id + i, agent, agent_version: agent === 'leader' ? version : '1', user_id: 'private-owner',
    request_id: 'swarm:' + id + ':' + (i + 1) + ':' + agent, start_policy: 'cold-only', status: 'completed',
    input: { agent, leader: 'leader', run_id: id, round: i + 1, protocol: 'sentra.swarm.v1',
      peers: [agent === 'leader' ? worker : 'leader'],
      messages: [{ from: turns[i - 1] ?? null, origins: i ? [turns[i - 1]] : [], text: 'private inbox' }] },
  } as SessionView))
  return monitor(sessions, 0).conversations[0]
}

const base = conversation('first-run')
const current = conversation('second-run', 'beta', 'new', true)

it('shows signed deltas and changes to active routes and versions', () => {
  const report = compareRuns(base, current)
  expect(report.added).toEqual(['beta'])
  expect(report.removed).toEqual(['alpha'])
  expect(report.changed).toEqual(['leader'])
  expect(report.metrics.find(m => m.label === 'Sessions')).toMatchObject({ before: 2, after: 3, delta: 1 })
  expect(report.routes.find(m => m.label === 'leader → alpha')?.delta).toBe(-1)
  expect(report.routes.find(m => m.label === 'beta → leader')?.delta).toBe(1)
  expect(compareRuns(current, base).added).toEqual(['alpha'])
  expect(report.flags.selectionChanged).toBeNull()
  const markup = renderToStaticMarkup(<Difference base={base} current={current}/>)
  expect(markup).toContain('Export comparison counts')
  expect(markup).not.toContain('private inbox')
  expect(markup).not.toContain('Compare completed votes')
})

it('exports aggregate changes without names, versions, routes or messages', () => {
  const counts = comparisonCounts(compareRuns(base, current))
  expect(counts).toMatchObject({ added: 1, removed: 1, versionChanges: 1, routesIncreased: 2, routesDecreased: 1 })
  for (const secret of ['private', 'first-run', 'second-run', 'alpha', 'beta', '→', 'new', 'old']) {
    expect(JSON.stringify(counts)).not.toContain(secret)
  }
})

it('excludes the same run, inconsistent history, other owners and incompatible modes', async () => {
  const read = vi.fn()
  const others = [base, { ...current, warnings: ['history gap'] }, { ...current, owner: 'elsewhere' },
    { ...current, hasDispatch: true }]
  for (const other of others) {
    expect(comparable(base, other)).toBe(false)
    expect(() => compareRuns(base, other)).toThrow()
    await expect(compareVotes(base, other, read)).rejects.toThrow()
  }
  expect(read).not.toHaveBeenCalled()
  expect(renderToStaticMarkup(<SwarmComparison current={base} runs={others}/>)).toBe('')
  const html = renderToStaticMarkup(<SwarmComparison current={base} runs={[...others, current]}/>)
  expect(html).toContain('second-run')
  expect(html).not.toContain('elsewhere')
})
