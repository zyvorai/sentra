// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { expect, it } from 'vitest'
import type { AgentRecord, SessionView } from '../api/agents'
import { auditFacts } from './knowledgeAudit'
import { teams, performance } from './teamPerformance'

it('retains evidence and distinguishes conflicts, invalid dates and duplicates', () => {
  const source = 'Owner: Ops\nFact Support.hours: 24\nReview-by: 2026-12-01'
  const report = auditFacts([source, source, 'Fact support.hours: 12\nReview-by: 2026-02-29', 'plain']
    .map((text,i) => ({title:String(i), text})), '2026-12-01')
  expect(report.conflicts[0][1][2]).toEqual({value:'12', line:1, source:2})
  expect(report.owners.get('Ops')?.size).toBe(2)
  expect(report.dates.map(d => d.status)).toEqual(['Due','Due','Invalid'])
  expect(report.duplicates).toEqual([[0,1]])
  expect(report.undated).toEqual([3])
})

it('caps analysis without treating identical values as contradictions', () => {
  const report = auditFacts([{title:'x',text:'Fact k: same\n'.repeat(4100)}], '2026-12-01')
  expect(report.conflicts).toEqual([])
  expect(report.skipped).toBe(4)
})

const inputs = {minutes:30, hourly:100, charge:10, deadline:10, target:90, budget:20}
const start = '2026-12-01T00:00:00Z'
const row = {agent:'ops',agent_version:'v1',created_at:start, updated_at:'2026-12-01T00:10:00Z',status:'completed'} as SessionView
it('charges starts and excludes cancellations from SLA outcomes', () => {
  const result = performance([row, {...row,status:'expired'}, {...row,status:'cancelled'}], inputs)
  expect(result).toMatchObject({ total:2,onTime:1,rate:0.5,hours:0.5,cost:30,net:20,over:true,meets:false })
  expect(performance([], inputs).meets).toBeNull()
  expect(performance([row], {...inputs, charge:0}).roi).toBeNull()
  expect(() => performance([row], {...inputs, charge:NaN})).toThrow()
})

it('separates retired versions and ranks larger successful samples higher', () => {
  const registry = ['ops','other'].map(name => ({ name, version:'v1', manifest:{skills:['backup'],department:'IT'} } as AgentRecord))
  const data = [row, {...row,agent_version:'old'}, ...Array(10).fill({...row,agent:'other'})]
  const report = teams(registry,data,Date.parse(start)+600000,1,'','BACKUP',inputs)
  expect(report.experts[0].agent).toBe('other')
  expect(report.departments[0].runs).toBe(11)
  expect(report.excluded).toBe(1)
})
