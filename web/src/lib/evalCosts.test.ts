// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { expect, test } from 'vitest'
import type { EvalRun, EvalSet } from '../api/agentGateway'
import { costReport, estimate, scenario } from './evalCosts'

const set:EvalSet = {
  id:'private-set', agent:'private-agent', name:'private-name', created_at:new Date().toISOString(),
  cases:['private-a','private-b'].map(name => ({name,checks:[{kind:'completed'}]})),
}
const plan = scenario('10','3')!
function run(id:string, a=.1, b=.2):EvalRun {
  return {
    id, agent:set.agent, eval_id:set.id, agent_version:'private-version', started_at:set.created_at,
    status:'done', total:2, results:set.cases.map(({name,checks},i) => ({
      name, cost:i ? b : a, passed:false, session_id:'private-session',
      checks:checks.map(check => ({check,passed:false,detail:'private-detail'})),
    })),
  }
}

test('restricts scenario inputs to safe ranges and microdollar precision', () => {
  expect(scenario('10000','0.000001')).toEqual({count:10000,budget:1})
  for (const count of ['0','-1','10001','1.5','1e2']) expect(scenario(count,'0')).toBeNull()
  for (const budget of ['','-1','100000000','1.0000001']) expect(scenario('1',budget)).toBeNull()
})

test('counts charged failed assertions and avoids floating point budget errors', () => {
  const [row] = estimate(set,[run('1')],plan)
  expect(row.projection).toMatchObject({batch:3000000,remaining:0,affordable:10})
  expect(row.projection?.cases[0].ordinal).toBe(2)
})

test('uses whole runs even when case peaks occur in different attempts', () => {
  const other = run('2',.2,.1)
  other.results.reverse()
  const [row] = estimate(set,[run('1'),other],plan)
  expect(row.projection?.p95).toBe(300000)
  expect(row.projection?.cases.map(c => c.p95)).toEqual([200000,200000])
})

test('nearest rank p95 drops one outlier in twenty observations', () => {
  const runs = Array.from({length:20},(_,i) => run(String(i),i+1,1))
  expect(estimate(set,runs,plan)[0].projection).toMatchObject({median:11000000,p95:20000000,peak:21000000})
})

test('does not price missing, unsafe or unknown amounts', () => {
  const rows = [0,-1,NaN,Infinity,1e12,1e-10].map((cost,i) => run(String(i),cost))
  const [row] = estimate(set,rows,plan)
  expect(row.meta.excluded.unknown).toBe(6)
  expect(row.projection).toBeNull()
})

test('reports excluded attempts separately and rejects ambiguous records', () => {
  const error = run('err')
  error.results[0].error = 'private'
  const changed = run('changed')
  changed.results[1].checks = []
  const rows = [error,changed,run('a'),run('a'),{...run('b'),total:3},{...run('c'),started_at:'bad'}]
  expect(estimate(set,rows,plan)[0].meta.excluded).toEqual({error:1,changed:1,duplicate:2,partial:1,date:1})
})

test('separates versions and exports no names, IDs or checks', () => {
  const rows = estimate(set,[run('private-1'),{...run('2'),agent_version:'private-next'},
    {...run('3'),agent:'other'},{...run('4'),eval_id:'other'}],plan)
  expect(rows.map(r => r.meta.samples)).toEqual([1,1])
  expect(JSON.stringify(costReport(plan,rows))).not.toContain('private')
})
