// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { expect, test } from 'vitest'
import type { EvalRun, EvalCase } from '../api/agentGateway'
import { readiness } from './evalReadiness'

const cases: EvalCase[] = [{name:'private-case',checks:[{kind:'completed'}]}]
function run(i:number, passed=true): EvalRun {
  return {
    id:'private-'+i, eval_id:'ev',agent:'private-agent',agent_version:'v',total:1,
    started_at:new Date(i*1000).toISOString(),status:'done',
    results:[{name:'private-case',passed,cost:1,session_id:'private-session',
      checks:[{check:{kind:'completed'},passed,detail:'private-detail'}]}],
  }
}
const review = (runs: EvalRun[]) => readiness(runs,cases,'v',2)

test('only the newest required runs on the chosen version count', () => {
  const runs = [run(1,false),run(3),run(2),{...run(4,false),agent_version:'other'}]
  expect(review(runs).report.ready).toBe(true)
  expect(review(runs.slice(2)).report.ready).toBe(false)
  expect(runs[0].id).toBe('private-1')
})

test('stops the streak at a failure and keeps links out of JSON', () => {
  const {rows,report} = review([run(1,false),run(2)])
  expect(rows[0].lastProblem).toBe('private-session')
  expect(report.cases[0]).toMatchObject({mixed:true,streak:1,history:['pass','fail']})
  expect(JSON.stringify(report)).not.toContain('private')
})

test('does not skip partial or running attempts to find older passes', () => {
  for (const latest of [{...run(3),total:2},{...run(3),status:'running' as const}]) {
    const {report} = review([run(1),run(2),latest])
    expect(report.ready).toBe(false)
    expect(report.cases[0].history).toEqual(['incomplete','pass'])
  }
})

test('invalid dates and duplicate IDs cannot establish readiness', () => {
  expect(review([run(1),run(2),run(2)]).report.ready).toBe(false)
  expect(review([run(1),run(2),{...run(3),started_at:'bad'}]).report.ready).toBe(false)
  expect(() => readiness([],cases,'v',0)).toThrow()
})

test('distinguishes execution errors, missing results, changed and absent checks', () => {
  const original = run(2).results[0]
  for (const [reason,patch] of Object.entries({
    error:{error:'private'},missing:{name:'other'},unknown:{checks:[]},
    changed:{checks:[{check:{kind:'contains' as const,text:'other'},passed:true}]},
  })) {
    const latest = run(2)
    latest.results = [{...original,...patch}]
    const {report} = review([run(1),latest])
    expect(report.cases[0].history[0]).toBe(reason)
    expect(report.cases[0].mixed).toBe(false)
    expect(report.ready).toBe(false)
  }
})

test('rejects ambiguous cases, extra tests and inconsistent check outcomes', () => {
  const latest = run(2)
  latest.total = 2
  latest.results.push(run(1).results[0])
  expect(review([run(1),latest]).report.cases[0].history[0]).toBe('duplicate')
  latest.results[1].name = 'unexpected'
  expect(review([run(1),latest]).report.extra).toBe(1)
  expect(readiness([run(1),run(2)],cases.concat(cases),'v',2).report.ready).toBe(false)
  const inconsistent = run(2)
  inconsistent.results[0].checks[0].passed = false
  expect(review([run(1),inconsistent]).report.ready).toBe(false)
})
