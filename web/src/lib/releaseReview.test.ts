// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { expect, test } from 'vitest'
import type { AgentRecord, SessionView } from '../api/agents'
import type { EvalRun, EvalSet, ShadowRun, Schedule } from '../api/agentGateway'
import { DAY } from './agentInsights'
import {
  cohort, evalMatrix, manifestChanges, releaseReport, replayEvidence,
  reviewFindings, reviewLink, scheduleImpact,
} from './releaseReview'
import { snapshot, type ReleaseData } from './releaseSources'

const now = DAY*40
const iso = (t:number) => new Date(t).toISOString()
const live:AgentRecord = {
  name:'private-agent', version:'private-live', created_at:iso(0),digest_sha256:'private-digest',
  manifest:{template:'private-template',credentials:['private-a','private-b'],allow_private_networks:false},
}
const candidate:AgentRecord = {
  ...live, version:'private-version',
  manifest:{ ...live.manifest,credentials:['private-b','private-c'], allow_private_networks:true,
    guardrails:{pii:'redact'}, max_concurrent_sessions:0,home_volume:{name:'private-home'} },
}
const data:ReleaseData = {
  live,records:[live,candidate],now,sets:[],runs:[],sessions:[],replays:[],schedules:[],halt:{all:null,agents:{}},
}

function session(id:string, status:string, start:number):SessionView {
  return {
    id,agent:live.name,agent_version:live.version,created_at:iso(start),updated_at:iso(start+100),
    last_event_seq:0,status,sandbox_id:'private-box',input:'private-input',
  }
}

const suite:EvalSet = {
  id:'private-suite',agent:live.name,name:'private-name',created_at:iso(0),nightly:true,
  cases:[{name:'private-case',checks:[{kind:'completed'}]}],
}
function attempt(i:number, passed:boolean):EvalRun {
  return {
    id:'private-attempt-'+i,agent:live.name,agent_version:i ? candidate.version : live.version,
    eval_id:suite.id,total:1,status:'done',started_at:iso(i),
    results:[{name:'private-case',cost:1,passed,checks:[{check:{kind:'completed'},passed}]}],
  }
}
const replay:ShadowRun = {
  id:'private-replay',agent:live.name,candidate_version:candidate.version,
  status:'done',total:1,started_at:iso(1),
  items:[{
    baseline_session:'private-source',baseline_version:live.version,baseline_status:'completed',
    candidate_session:'private-target',candidate_status:'failed',baseline_cost:1,candidate_cost:2,
    verdict:'regressed',note:'private-note',
  }],
}

test('link safely preserves punctuation and version identifiers', () => {
  const url = new URL(reviewLink('agent & name','a/b?c'),'https://example.org')
  expect(url.searchParams.get('agent')).toBe('agent & name')
  expect(url.searchParams.get('version')).toBe('a/b?c')
})

test('set comparisons ignore ordering and repeated references', () => {
  const reordered = {...live,manifest:{...live.manifest,credentials:['private-b','private-a','private-a']}}
  expect(manifestChanges(live,reordered)).toEqual([])
  const changes = manifestChanges(live,candidate)
  expect(changes.filter(c => c.area === 'Access')).toHaveLength(3)
  expect(changes.find(c => c.area === 'Capacity')?.after).toBe('0')
  expect(changes.find(c => c.area === 'Controls')?.after).toBe('redact')
  expect(changes.find(c => c.area === 'Data')?.after).toBe('private-home')
})

test('session window is bounded, version specific and independent of input ordering', () => {
  const rows = [
    session('old','failed',now-DAY-1),session('first','completed',now-DAY),
    session('active','running',now),session('failure','expired',now-5000),
    session('future','failed',now+1),{...session('alien','completed',now),agent:'other'},
    {...session('other','completed',now),agent_version:'other'},
  ]
  const result = cohort(rows,live,now,1)
  expect(result).toMatchObject({latest:'active',failure:'failure',stats:{
    runs:3,successRate:.5,active:1,p95:100,failed:1,
  }})
  expect(cohort(rows.reverse(),live,now,1)).toEqual(result)
})

test('matrix restricts run evidence to the current agent and suite', () => {
  const rows = [attempt(0,true),attempt(1,true),attempt(2,false),
    {...attempt(3,true),agent:'another'}, {...attempt(4,true),eval_id:'another'}]
  const [result] = evalMatrix([suite],rows,live,candidate,2)
  expect(result).toMatchObject({ready:false,observed:2,matched:1,mixed:1,points:-100,
    regressions:['private-case'],nightly:true})
})

test('an incomplete attempt blocks readiness even if previous complete attempts passed', () => {
  const runs = [attempt(0,true),attempt(1,true),attempt(2,true)]
  expect(evalMatrix([suite],runs,live,candidate,2)[0].ready).toBe(true)
  runs.push({...attempt(3,true),status:'running'})
  expect(evalMatrix([suite],runs,live,candidate,2)[0]).toMatchObject({ready:false,points:0})
})

test('suite without a live baseline keeps comparison unknown', () => {
  expect(evalMatrix([suite],[attempt(1,true),attempt(2,true)],live,candidate,2)[0])
    .toMatchObject({ready:true,points:null,gaps:null,matched:0})
})

test('replays exclude other baselines and never replace the latest incomplete attempt', () => {
  const partial:ShadowRun = {...replay,id:'partial',started_at:iso(2),status:'running',total:3,
    items:[...replay.items,{...replay.items[0],baseline_version:'other'}]}
  const result = replayEvidence([replay,partial,{...replay,agent:'another',started_at:iso(3)}],live,candidate)
  expect(result).toMatchObject({complete:false,omitted:1,regressed:1})
  expect(result?.pairs).toHaveLength(1)
  expect(replayEvidence([{...replay,candidate_version:'other'}],live,candidate)).toBeNull()
})

test('schedule inventory distinguishes disabled, overdue and missing starts', () => {
  const item = (t:number):Schedule => ({id:String(t),agent:live.name,cron:'* * * * *',next_run_at:iso(t)})
  const result = scheduleImpact([item(now),item(now+DAY),item(now-1),{...item(now),enabled:false},
    {...item(now),stopped_reason:'limit'},{...item(now),next_run_at:'bad'},{...item(now),agent:'other'}],live.name,now)
  expect(result).toEqual({total:6,withinDay:1,disabled:2,past:1,unknown:1,next:now})
})

test('an unavailable or newly live candidate invalidates the review', () => {
  expect(snapshot(data,'not-deployed',7,3)).toBeNull()
  expect(snapshot({...data,live:candidate},candidate.version,7,3)).toBeNull()
})

test('partial sources never turn into a healthy zero or an unpaused state', () => {
  const review = snapshot({...data,sessions:null,halt:null,sets:null,replays:null,schedules:null},candidate.version,7,3)!
  expect(review).toMatchObject({paused:null,baseline:null,candidate:null,evals:null,replay:null,schedules:null})
  expect(review.missing).toHaveLength(5)
  expect(reviewFindings(review).join(' ')).toContain('Unavailable sources')
})

test('pause checks are scoped to the selected name unless globally halted', () => {
  const pause = {reason:'private-reason',at:iso(now)}
  for (const halt of [{all:pause,agents:{}},{all:null,agents:{[live.name]:pause}}]) {
    expect(snapshot({...data,halt},candidate.version,7,3)?.paused).toBe(true)
  }
  expect(snapshot({...data,halt:{all:null,agents:{other:pause}}},candidate.version,7,3)?.paused).toBe(false)
})

test('allowlisted export omits names, targets, manifests, replay notes and identifiers', () => {
  const review = snapshot({...data,sets:[suite],runs:[attempt(0,true),attempt(1,false)],
    sessions:[session('private-session','failed',now-100)],replays:[replay]},candidate.version,7,3)!
  const report = releaseReport(review,[true,false])
  expect(report.evals?.[0].regressions).toBe(1)
  expect(report.replay?.regressed).toBe(1)
  expect(report.findings.join(' ')).toContain('regressed')
  expect(JSON.stringify(report)).not.toContain('private-')
})
