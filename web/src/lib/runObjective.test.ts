// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { expect, test } from 'vitest'
import type { SessionView } from '../api/agents'
import { DAY } from './agentInsights'
import { budget, objective, review } from './runObjective'

const goal = objective('99','60')!
const now = 3*DAY
function run(status='completed',start=DAY*2,elapsed=60000): SessionView {
  return {
    id:'private-id', agent:'private-agent', agent_version:'private-version', status,
    input:'private-input', error:'private-error', sandbox_id:'private-box', last_event_seq:0,
    created_at:new Date(start).toISOString(),updated_at:new Date(start+elapsed).toISOString(),
  }
}

test('validates percent precision and whole seconds', () => {
  expect(objective('99.99','1')).toEqual({bp:9999,deadline:1000})
  for (const value of ['','0','-1','100.01','1e2','9.999']) expect(objective(value,'1')).toBeNull()
  for (const value of ['0','1.5','-1','Infinity','10000000']) expect(objective('95',value)).toBeNull()
})

test('distinguishes no sample, perfect, and unattainable with retained misses', () => {
  expect(budget(0,0,10000)).toMatchObject({state:'No sample',rate:null,recovery:null})
  expect(budget(1,0,10000).state).toBe('On target')
  expect(budget(1,1,10000)).toMatchObject({state:'Below target',recovery:null})
})

test('rounds allowance down and computes the minimum additional successes', () => {
  expect(budget(99,1,9900)).toMatchObject({remaining:0,recovery:0,state:'On target'})
  expect(budget(98,1,9900)).toMatchObject({remaining:-1,recovery:1})
  for (const bp of [1,5000,9375,9900,9999]) {
    for (let good=0; good<50; good++) {
      const n = budget(good,3,bp).recovery!
      expect(budget(good+n,3,bp).state).toBe('On target')
      if (n) expect(budget(good+n-1,3,bp).state).toBe('Below target')
    }
  }
})

test('includes deadline equality and keeps failures independent of elapsed time', () => {
  const rows = [run(),run('completed',2*DAY,60001),run('failed'),run('expired'),run('cancelled'),run('running')]
  const {report,misses} = review(rows,'',1,now,goal)
  expect(report.current).toMatchObject({total:4,good:1,excluded:2,reasons:{late:1,failed:1,expired:1}})
  expect(misses).toHaveLength(3)
  expect(JSON.stringify(report)).not.toContain('private')
})

test('uses adjacent windows and omits invalid starts, future starts and other agents', () => {
  const rows = [run(),run('failed',DAY),run('expired',DAY-1),run('failed',now+1),
    {...run(),created_at:'invalid'}, {...run(),agent:'other'}]
  const {report} = review(rows,'private-agent',1,now,goal)
  expect(report.previous).toMatchObject({total:1,missed:1})
  expect(report.current).toMatchObject({total:1,good:1})
})

test('invalid completed timings cannot improve the observed rate', () => {
  const rows = [run('completed',now),run('completed',2*DAY,-1),{...run(),updated_at:'bad'},run('failed')]
  expect(review(rows,'',1,now,goal).report.current).toMatchObject({invalid:3,total:1,good:0})
})
