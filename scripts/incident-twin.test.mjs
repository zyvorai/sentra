// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { loadCouncil } from './incident-council.mjs'
import { simulate, minimize } from './incident-twin.mjs'

const council = await loadCouncil()
const example = new URL('./incident-twin.example.json',import.meta.url)
const sample = JSON.parse(await readFile(example))
const run = spec => simulate(spec,council)
const base = () => structuredClone({...sample,events:[],additions:[]})
const network = (at,until) => ({kind:'network',target:'reserve',at,until})

test('sample measures coverage and preserves original evidence',async () => {
  const input = structuredClone(sample)
  const result = await run(input)
  assert.equal(result.baseline.blockedMinutes,9)
  assert.equal(result.proposed.blockedMinutes,2)
  assert.equal(result.recoveredMinutes,7)
  assert.equal(result.lostMinutes,0)
  assert.equal(result.proposed.switches,2)
  assert.deepEqual(input,sample)
  assert.deepEqual(await run({...sample,events:sample.events.toReversed()}),result)
})

test('overlap, adjacent boundaries and recovery',async () => {
  const r = await run({...base(),events:[network(0,5),network(3,9),network(9,10),network(15,18)]})
  assert.equal(r.baseline.blockedMinutes,13)
  assert.equal(r.baseline.longestBlock,10)
  assert.deepEqual(r.baseline.siteMinutes,{reserve:7})
  assert.deepEqual(r.baseline,r.proposed)
})

test('evidence expires strictly after equality and review cannot repair network',async () => {
  const spec = base()
  spec.plan.maxAgeMin = 5
  spec.events = [{kind:'review',at:10,target:'reserve'},network(10,13)]
  const r = await run(spec)
  assert.equal(r.baseline.blockedMinutes,13)
  assert.equal(r.intervals.find(i => i.from === 4).baseline.target,null)
  assert.equal(r.intervals.find(i => i.from === 13).baseline.target,'reserve')
})

test('snapshot refresh restores only freshness',async () => {
  const spec = base()
  spec.plan.rpoMin = 5
  spec.events = [{kind:'snapshot',target:'reserve',at:6}]
  assert.equal((await run(spec)).baseline.blockedMinutes,13)
  spec.plan.options[1].restoreTested = false
  assert.equal((await run(spec)).baseline.blockedMinutes,20)
})

test('site outages also remove newly added capacity',async () => {
  const r = await run({...sample, events:[network(0,20),{kind:'site',target:'primary',at:5,until:12}]})
  assert.equal(r.proposed.blockedMinutes,7)
  assert.equal(r.isolatedOutages.baseline.failures.length,7)
  assert.equal(r.isolatedOutages.proposed.failures.length,8)
  assert.equal(r.isolatedOutages.proposed.blocked,0)
})

test('minimum search considers combinations and rejects fragmented hosts',async () => {
  const spec = structuredClone(sample)
  spec.additions.unshift({target:'primary',host:{cpu:0,memoryMiB:32768,gpu:4}})
  spec.additions.push(structuredClone(spec.additions[1]))
  const r = await minimize(spec,council)
  assert.deepEqual(r.indices,[1,2])
  assert.equal(r.status,'covered')
  assert.deepEqual((await minimize(base(),council)).indices,[])
  assert.deepEqual(await minimize(sample,council),{status:'infeasible',firstBlocked:10})
})

test('demand persists until replaced', async () => {
  const spec = base()
  spec.events = [{kind:'demand',replicas:5,at:2},{kind:'demand',replicas:2,at:8}]
  assert.equal((await run(spec)).baseline.blockedMinutes,6)
})

test('reject ambiguous, out-of-bounds or malformed input',async () => {
  for (const events of [
    [network(0,21)], [network(5,5)], [{...network(0,1),target:'absent'}],
    [{...network(0,1),kind:'host',index:3}], [{...network(0,1),kind:'other'}],
    Array(2).fill({kind:'demand',replicas:3,at:0}),Array(129).fill(network(1,2)),
    [{kind:'review',target:'reserve',at:3,networkReady:true}],
  ]) await assert.rejects(run({...sample,events}))
  await assert.rejects(run({...sample,minutes:0}))
  await assert.rejects(run({...sample,additions:[{target:'unknown',host:{}}]}))
})

test('CLI distinguishes unresolved risk from invalid invocation', () => {
  const cli = fileURLToPath(new URL('./incident-twin.mjs',import.meta.url))
  const result = spawnSync(process.execPath,[cli,fileURLToPath(example),'--minimize'])
  assert.equal(result.status,1)
  assert.equal(JSON.parse(result.stdout).firstBlocked,10)
  assert.equal(spawnSync(process.execPath,[cli]).status,2)
})

test('interval simulation matches independent minute-by-minute ballots',async () => {
  const spec = structuredClone(sample)
  spec.plan.rpoMin = 12
  spec.plan.maxAgeMin = 10
  spec.events.push({kind:'snapshot',at:7,target:'primary'},{kind:'review',at:11,target:'reserve'})
  const report = await run(spec)
  for (const mode of ['baseline','proposed']) {
    for (let minute=0; minute<20; minute++) {
      const plan = structuredClone(spec.plan)
      const [primary,reserve] = plan.options
      if (mode === 'proposed') primary.hosts.push(spec.additions[0].host)
      primary.snapshotAgeMin = minute < 7 ? 5+minute : minute-7
      reserve.snapshotAgeMin += minute
      primary.evidenceAgeMin += minute
      reserve.evidenceAgeMin = minute < 11 ? 2+minute : minute-11
      reserve.networkReady = minute < 3 || minute >= 12
      if (minute >= 8) plan.replicas = 4
      if (minute >= 10 && minute < 14) primary.hosts[1].cpu = 0
      const ballot = await council(plan)
      const interval = report.intervals.find(i => i.from <= minute && i.to > minute)
      assert.equal(interval[mode].target,ballot.history.at(-1).target)
    }
  }
})
