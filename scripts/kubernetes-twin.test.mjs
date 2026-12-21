// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { capture, inventory, quantity } from './kubernetes-twin.mjs'

const template = fileURLToPath(new URL('./incident-twin.example.json',import.meta.url))
const cli = fileURLToPath(new URL('./kubernetes-twin.mjs',import.meta.url))
const spec = JSON.parse(await readFile(template))
const mapping = {primary:['a','b'],reserve:['c','d','e']}
const gpu = 'nvidia.com/gpu'
const container = (cpu,memory='0',devices='0') =>
  ({name:'worker',resources:{requests:{cpu,memory,[gpu]:devices}}})
const pod = () => ({spec:{nodeName:'a',containers:[container('250m','512Mi','1')]},status:{phase:'Running'}})
const nodes = () => ({apiVersion:'v1',kind:'NodeList',items:['a','b','c','d','e'].map(name => ({
  metadata:{name},spec:{},status:{conditions:[{type:'Ready',status:'True'}],
    allocatable:{cpu:'8500m',memory:'16Gi',pods:'32',[gpu]:'4'}},
}))})
const list = (...items) => ({apiVersion:'v1',kind:'PodList',items})
const first = (...items) => inventory(spec,mapping,nodes(),list(...items)).audit[0].capacity

test('quantity arithmetic is conservative and exact',() => {
  assert.equal(quantity('1.25','cpu'),1250n)
  assert.equal(quantity('1n','cpu'),1n)
  assert.equal(quantity('1n','cpu',false),0n)
  assert.equal(quantity('0.5Gi','memory'),536870912n)
  assert.equal(quantity('2G','memory'),2000000000n)
  assert.equal(quantity('1024Ki','memory'),1048576n)
  for (const value of ['-1','1e3','1x',false,null,'Infinity']) assert.throws(()=>quantity(value,'cpu'))
  assert.throws(()=>quantity('500m',gpu))
})

test('subtract assigned requests and round down only after summing',() => {
  assert.deepEqual(first(pod(),pod()),{cpu:8,memoryMiB:15360,gpu:2})
  assert.deepEqual(first(pod(),pod(),pod()),{cpu:7,memoryMiB:14848,gpu:1})
  assert.equal(first(...Array.from({length:5},pod)).gpu,0)
})

test('peak initialization includes restartable sidecars and overhead',() => {
  const p = pod()
  p.spec.initContainers = [{...container('500m','1Gi'),restartPolicy:'Always'},container('3','2Gi')]
  p.spec.overhead = {cpu:'50m',memory:'64Mi'}
  assert.deepEqual(first(p),{cpu:4,memoryMiB:13248,gpu:3})
})

test('account for pod-level requests, in-place changes and limits',() => {
  const p = pod()
  p.spec.resources = {requests:{memory:'4Gi'}}
  p.status.containerStatuses = [{name:'worker',allocatedResources:{cpu:'2500m'}}]
  p.spec.containers[0].resources = {limits:{[gpu]:'3'}}
  assert.deepEqual(first(p),{cpu:6,memoryMiB:12288,gpu:1})
})

test('skip terminated pods but count terminating and assigned pending pods',() => {
  const done = pod(), pending = pod(), terminating = pod(), waiting = pod()
  done.status.phase = 'Succeeded'
  pending.status.phase = 'Pending'
  terminating.metadata = {deletionTimestamp:'2026-01-01T00:00:00Z'}
  delete waiting.spec.nodeName
  const report = inventory(spec,mapping,nodes(),list(done,pending,terminating,waiting))
  assert.equal(report.pending,1)
  assert.equal(report.audit[0].activePods,2)
})

test('keep disabled and missing nodes in their mapped positions',() => {
  const n = nodes()
  n.items[0].spec.unschedulable = true
  n.items[1].spec.taints = [{effect:'NoSchedule'}]
  n.items[2].status.conditions[0].status = 'Unknown'
  n.items.splice(3,1)
  n.items.reverse()
  const r = inventory(spec,mapping,n,list())
  assert.deepEqual(r.audit.map(row=>row.reason),['draining','tainted','not-ready','missing',null])
  assert.deepEqual(r.scenario.plan.options[1].hosts.map(h=>h.cpu),[0,0,8])
  assert.equal(spec.plan.options[0].hosts[0].cpu,8)
})

test('pod slot limit constrains additional replica count',() => {
  const n = nodes()
  n.items[0].status.allocatable.pods = '2'
  assert.equal(inventory(spec,mapping,n,list(pod())).audit[0].capacity.cpu,2)
  assert.equal(inventory(spec,mapping,n,list(pod(),pod())).audit[0].reason,'pod-limit')
})

test('reject ambiguous and incomplete snapshots',() => {
  assert.throws(()=>inventory(spec,mapping,nodes(),{...list(),metadata:{continue:'more'}}))
  assert.throws(()=>inventory(spec,mapping,{...nodes(),items:[]},list()))
  assert.throws(()=>inventory(spec,{...mapping,primary:['a','d']},nodes(),list()))
  assert.throws(()=>inventory(spec,{...mapping,primary:['a']},nodes(),list()))
  assert.throws(()=>inventory(spec,mapping,nodes(),list({})))
  const n = nodes()
  delete n.items[0].status.allocatable.memory
  assert.throws(()=>inventory(spec,mapping,n,list()))
})

test('live connector only requests nodes and cluster-wide pods in explicit context',async () => {
  const calls = []
  const result = await capture('ops@lab',async (binary,args,opts)=>{
    calls.push([binary,...args])
    assert.equal(opts.timeout,30000)
    assert.equal(opts.shell,undefined)
    return {stdout:Buffer.from(JSON.stringify(args.includes('nodes') ? nodes() : list()))}
  })
  assert.deepEqual(calls,['nodes','pods'].map(k=>['kubectl','--context=ops@lab','--request-timeout=20s',
    'get',k,'-o','json',...(k==='pods'?['--all-namespaces']:[])]))
  assert.equal(result.nodes.items.length,5)
  await assert.rejects(capture('--bad'),/explicit/)
  await assert.rejects(capture('ops',async()=>{throw Error('secret')}),e=>!e.message.includes('secret'))
})

test('offline CLI feeds all four agents without leaking workload details',async t => {
  const dir = await mkdtemp(join(tmpdir(),'sentra-k8s-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const p = pod()
  p.spec.containers[0].env = [{name:'PRIVATE',value:'secret-marker'}]
  const paths = []
  for (const [name,body] of Object.entries({mapping,nodes:nodes(),pods:list(p)})) {
    paths.push(join(dir,name))
    await writeFile(paths.at(-1),JSON.stringify(body))
  }
  const args = [cli,template,paths[0],'--files',paths[1],paths[2]]
  const result = spawnSync(process.execPath,args,{encoding:'utf8'})
  assert.equal(result.status,1,result.stderr)
  assert.doesNotMatch(result.stdout+result.stderr,/secret-marker/)
  const output = JSON.parse(result.stdout)
  assert.equal(output.audit[0].capacity.gpu,3)
  assert.equal(output.report.proposed.blockedMinutes,2)
  assert.equal(output.report.baseline.blockedMinutes,4)
  const search = spawnSync(process.execPath,[...args,'--minimize'],{encoding:'utf8'})
  assert.equal(search.status,1)
  assert.equal(JSON.parse(search.stdout).report.status,'infeasible')
})

test('reject malformed requests instead of treating them as zero',() => {
  const p = pod()
  p.spec.containers[0].resources.requests = '2 CPU'
  assert.throws(()=>first(p),/resource map/)
})

test('context CLI passes real subprocess output through the council', {skip:process.platform==='win32'},async t=>{
  const dir = await mkdtemp(join(tmpdir(),'sentra-kubectl-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const map = join(dir,'map.json')
  await writeFile(map,JSON.stringify(mapping))
  const n = nodes()
  n.items[0].status.allocatable[gpu] = '5'
  const fake = join(dir,'kubectl')
  await writeFile(fake,`#!/bin/sh
case "$*" in
  "--context=lab --request-timeout=20s get nodes -o json") echo '${JSON.stringify(n)}' ;;
  "--context=lab --request-timeout=20s get pods -o json --all-namespaces") echo '${JSON.stringify(list())}' ;;
  *) echo 'sensitive-error' >&2; exit 1 ;;
esac
`,{mode:0o700})
  const invoke = context => spawnSync(process.execPath,[cli,template,map,'--context',context],
    {env:{PATH:dir},encoding:'utf8'})
  const ok = invoke('lab')
  assert.equal(ok.status,1,ok.stderr)
  assert.equal(JSON.parse(ok.stdout).source,'context')
  assert.equal(JSON.parse(ok.stdout).audit[0].capacity.gpu,5)
  const failed = invoke('other')
  assert.equal(failed.status,2)
  assert.equal(failed.stdout,'')
  assert.doesNotMatch(failed.stderr,/sensitive-error/)
})
