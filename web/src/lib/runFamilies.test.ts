// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { expect, test } from 'vitest'
import type { SessionView } from '../api/agents'
import { families, familyLink, familyReport, selectFamilies, timing } from './runFamilies'

function run(id: string, parent: string | null = null, status = 'completed', start = 0, end = 10): SessionView {
  return {
    id, parent_session_id: parent, status, agent: 'private-agent', agent_version: 'private-version',
    sandbox_id: 'private-box', user_id: 'private-user', input: 'private-input', error: 'private-error',
    created_at: new Date(start).toISOString(), updated_at: new Date(end).toISOString(), last_event_seq: 0,
  }
}

test('orders siblings by creation and groups descendants before the next sibling', () => {
  const rows = [run('a','r','failed',5), run('r'), run('b','r','running',3), run('c','b','hibernating',7)]
  const [group] = families(rows)
  expect(group.branches.map(b => [b.session.id,b.depth,b.childCount])).toEqual([
    ['r',0,2], ['b',1,1], ['c',2,0], ['a',1,0],
  ])
  expect(group).toMatchObject({ depth: 2, unresolved: 2, openAfterParent: 1, failures: 1 })
  expect(families(rows.reverse())).toEqual([group])
})

test('missing parents never connect unrelated visible roots', () => {
  const groups = families([run('a','hidden'), run('b','hidden'), run('c','b')])
  expect(groups.map(g => [g.issue, g.branches.length])).toEqual([['missing',1],['missing',2]])
})

test('cuts cycles at a stable member and preserves earlier descendants and source links', () => {
  const rows = [run('leaf','b'),run('b','a','completed',2),run('a','b','completed',1),run('self','self')]
  const groups = families(rows)
  expect(groups.map(g => [g.issue,g.root.id,g.branches.length])).toEqual([['cycle','a',3],['cycle','self',1]])
  expect(rows[2].parent_session_id).toBe('b')
  expect(familyReport(groups[0],20).sessions.map(s => s.parent)).toEqual([null,1,2])
})

test('walks deep delegations without recursive calls', () => {
  const rows = Array.from({length: 12000}, (_,i) => run(String(i), i ? String(i-1) : null))
  expect(families(rows)[0].depth).toBe(11999)
})

test('matches a single child while retaining the entire family', () => {
  const groups = families([run('r'),run('c','r','expired'),run('other')])
  const ids = new Set(['c'])
  for (const mode of ['all','delegated','failed'] as const) {
    expect(selectFamilies(groups,ids,mode)[0].branches).toHaveLength(2)
  }
  expect(selectFamilies(groups,ids,'lingering')).toEqual([])
  expect(selectFamilies(groups,ids,'incomplete')).toEqual([])
})

test('touching and zero-length intervals do not increase peak overlap', () => {
  const [group] = families([run('r'),run('a','r','completed',0,5),run('b','r','hibernating',5),run('c','r','completed',5,5)])
  const chart = timing(group,20)
  expect(chart).toMatchObject({peak: 2, duration: 20, omitted: 0})
  expect(chart.rows.find(b => b.session.id === 'b')).toMatchObject({ms: 15, offset: 25, width: 75})
})

test('preserves rows when no timing can be inferred', () => {
  const [group] = families([{...run('r'), updated_at:'bad'},run('a','r','failed',9,2),run('b','r','running',50)])
  const chart = timing(group,20)
  expect(chart).toMatchObject({peak: 0, duration: null, omitted: 3})
  expect(chart.rows.map(r => r.ms)).toEqual([null,null,null])
})

test('exports only ordinal topology and timing metadata', () => {
  const [group] = families([run('private-root'),run('private-child','private-root','running')])
  const report = familyReport(group,20)
  expect(JSON.stringify(report)).not.toMatch(/private|1970/)
  expect(report.sessions[1]).toEqual({number:2,parent:1,depth:1,status:'running',durationMs:20,openAfterParent:true})
  expect(familyLink('a/b&c')).toBe('/app/runs?family=a%2Fb%26c')
})
