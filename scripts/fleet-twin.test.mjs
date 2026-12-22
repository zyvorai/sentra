// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { loadCouncil } from './incident-council.mjs'
import { collect, route, rehearseFleet } from './fleet-twin.mjs'

const local = name => fileURLToPath(new URL(name,import.meta.url))
const read = async name => JSON.parse(await readFile(local(name)))
const template = await read('./incident-twin.example.json')
const config = await read('./fleet-twin.example.json')
const council = await loadCouncil()
function cluster(context) {
  const site = config.sites.find(s => s.context === context)
  const items = site.hosts.map((name,i) => ({
    metadata:{name,uid:context+'-'+i,labels:{'topology.kubernetes.io/zone':i===0?'zone-a':'zone-b'}},
    status:{conditions:[{type:'Ready',status:'True'}],
      allocatable:{cpu:'8',memory:'32Gi',pods:'100','nvidia.com/gpu':'4'}}
  }))
  const pods = context === 'east' ? [{spec:{nodeName:'worker-0',containers:[
    {name:'app',resources:{requests:{cpu:'2'}}}]}}] : []
  return {nodes:{kind:'NodeList',apiVersion:'v1',items},pods:{kind:'PodList',apiVersion:'v1',items:pods}}
}
const options = {live:true,fetchCluster:cluster,clock:()=>100000}
const run = (cfg=config,overrides={}) => collect(template,cfg,{...options,...overrides})

test('same node names stay separate and original scenario stays intact',async()=>{
  const copy = structuredClone(template)
  const fleet = await run()
  assert.equal(fleet.scenario.plan.options[0].hosts[0].cpu,6)
  assert.equal(fleet.scenario.plan.options[1].hosts[0].cpu,8)
  assert.deepEqual(template,copy)
  assert.doesNotMatch(JSON.stringify(fleet),/worker-0|east-0|containers/)
})

test('reject aliases even if context names differ',async()=>{
  await assert.rejects(run(config,{fetchCluster:()=>cluster('west')}),/UID/)
})

test('validate every context before collecting',async()=>{
  let calls = 0
  for (const context of ['east','--west','']) {
    const cfg = structuredClone(config)
    cfg.sites[1].context = context
    await assert.rejects(run(cfg,{fetchCluster:()=>{calls++}}),/contexts/)
  }
  assert.equal(calls,0)
})

test('default mode never launches context collection',async()=>{
  await assert.rejects(collect(template,config),/fields/)
})

test('validate age, skew and clock direction',async()=>{
  for (const times of [[0,1000,2000,91000,91000],[0,0,0,0,301000],[0,0,0,1000,999]]) {
    await assert.rejects(run(config,{clock:()=>times.shift()}),/skew|stale/)
  }
})

test('missing zone and unassigned new host rejected',async()=>{
  await assert.rejects(run({...config,additionZones:[]}),/zones/)
  await assert.rejects(run(config,{fetchCluster:context=>{
    const snapshot = cluster(context)
    delete snapshot.nodes.items[0].metadata.labels
    return snapshot
  }}),/zone/)
})

test('correlated loss removes additions and original nodes in both clusters',async()=>{
  const fleet = await run()
  const result = await rehearseFleet(fleet,council)
  assert.equal(result.cases.length,4)
  const outage = result.cases.find(c=>c.name==='zone-b')
  assert.equal(outage.proposed.blockedMinutes,20)
  assert.deepEqual(outage.proposed.segments,[{from:0,to:20,target:null}])
  assert.equal(result.covered,false)
  const other = await rehearseFleet(await run({...config,additionZones:['zone-c']}),council)
  assert.equal(other.cases.find(c=>c.name==='zone-b').proposed.blockedMinutes,12)
})

test('cluster loss overlaps reserve maintenance',async()=>{
  const result = await rehearseFleet(await run(),council)
  const lost = result.cases.find(c=>c.name==='primary')
  assert.equal(lost.proposed.blockedMinutes,9)
  assert.equal(lost.proposed.singleChoiceMinutes,11)
  assert.equal(result.scheduled.proposed.blockedMinutes,2)
})

function intervals(masks) {
  return masks.map((mask,i)=>({from:i,to:i+1,baseline:{
    sites:['a','b','c'].map((target,j)=>({target,issues:mask & (1<<j)?[]:['blocked']}))
  }}))
}
function best(masks,i=0,last=0) {
  if (i===masks.length) return 0
  if (!masks[i]) return best(masks,i+1,0)
  return Math.min(...[1,2,4].filter(bit=>bit&masks[i]).map(bit=>
    Number(last!==0 && bit!==last)+best(masks,i+1,bit)))
}
test('minimum switches agrees with exhaustive search across 4096 schedules',()=>{
  for (let n=0;n<4096;n++) {
    const masks = [0,3,6,9].map(shift=>(n>>shift)&7)
    const result = route(intervals(masks),'baseline')
    assert.equal(result.switches,best(masks))
    for (let i=0;i<4;i++) {
      const {target} = result.segments.find(s=>s.from<=i && i<s.to)
      if (masks[i]) assert.ok(masks[i] & (1<<['a','b','c'].indexOf(target)))
      else assert.equal(target,null)
    }
  }
})

test('offline CLI resolves paths relative to manifest and rejects stale data',async t=>{
  const dir = await mkdtemp(join(tmpdir(),'sentra-fleet-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const cfg = structuredClone(config)
  for (const site of cfg.sites) {
    const snapshot = cluster(site.context)
    delete site.context
    site.capturedAt = new Date().toISOString()
    for (const kind of ['nodes','pods']) {
      site[kind] = site.target+'-'+kind+'.json'
      await writeFile(join(dir,site[kind]),JSON.stringify(snapshot[kind]))
    }
  }
  const path = join(dir,'fleet.json')
  const invoke = () => spawnSync(process.execPath,[local('./fleet-twin.mjs'),
    local('./incident-twin.example.json'),path],{encoding:'utf8'})
  await writeFile(path,JSON.stringify(cfg))
  const res = invoke()
  assert.equal(res.status,1,res.stderr)
  assert.equal(JSON.parse(res.stdout).cases.length,4)
  const scenario = join(dir,'maintenance.json')
  const plan = file => spawnSync(process.execPath,[local('./fleet-maintenance.mjs'),
    scenario,path,file],{encoding:'utf8'})
  await writeFile(scenario,JSON.stringify(template))
  const policy = local('./fleet-maintenance.example.json')
  const gap = plan(policy)
  assert.equal(gap.status,1)
  assert.deepEqual(JSON.parse(gap.stdout).proposed.gaps,[{from:10,to:12}])
  await writeFile(scenario,JSON.stringify({...template,events:template.events.filter(e=>e.kind!=='host')}))
  const maintenance = plan(policy)
  assert.equal(maintenance.status,0,maintenance.stderr + maintenance.stdout)
  const {proposed} = JSON.parse(maintenance.stdout)
  assert.deepEqual(proposed.steps.map(s => s.target),['reserve','primary'])
  assert.equal(proposed.finish,16)
  const impossible = join(dir,'impossible.json')
  await writeFile(impossible,JSON.stringify({cooldown:0,
    jobs:[{target:'primary',earliest:3,deadline:12,duration:1}]}))
  const blocked = plan(impossible)
  assert.equal(blocked.status,1)
  assert.equal(JSON.parse(blocked.stdout).proposed.status,'no-fallback')
  cfg.sites[0].capturedAt = new Date(0).toISOString()
  await writeFile(path,JSON.stringify(cfg))
  assert.equal(invoke().status,2)
  assert.equal(plan(policy).status,2)
})

test('redundant sites pass all single domain losses with no scheduled events',async()=>{
  const twin = structuredClone(template)
  twin.events = []
  twin.additions = []
  const cfg = structuredClone(config)
  cfg.additionZones = []
  const fleet = await collect(twin,cfg,{...options,fetchCluster:context=>{
    const snapshot = cluster(context)
    snapshot.pods.items = []
    for (const node of snapshot.nodes.items) node.metadata.labels['topology.kubernetes.io/zone'] = context
    return snapshot
  }})
  const result = await rehearseFleet(fleet,council)
  assert.equal(result.covered,true)
  assert.equal(result.cases.every(c=>c.proposed.blockedMinutes===0),true)
})
