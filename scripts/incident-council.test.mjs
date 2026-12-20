// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { loadCouncil } from './incident-council.mjs'

const rehearse = await loadCouncil()
const sample = JSON.parse(await readFile(new URL('../examples/merion-agents/incident-lead/example.json',import.meta.url)))
test('revises to the first jointly acceptable site', async () => {
  const report = await rehearse(sample)
  assert.equal(report.status, 'supported')
  assert.equal(report.history[1].target, 'reserve')
  assert.deepEqual(report.history[0].ballots[0].issues[0], ['single-host-loss'])
})
test('accepts the first option when the GPU constraint is removed', async () => {
  const result = await rehearse({...sample, unit:{...sample.unit,gpu:0}})
  assert.equal(result.history.length, 1)
  assert.equal(result.status,'supported')
})
test('cannot pool fragmented resources', async () => {
  const plan = structuredClone(sample)
  plan.options[1].hosts = [{cpu:0,memoryMiB:40960,gpu:10},{cpu:32,memoryMiB:0,gpu:10}]
  assert.equal((await rehearse(plan)).status,'human_review')
})
for (const [key,value] of Object.entries({ restoreTested:false, snapshotAgeMin:11, verifyMin:9,
  rollbackMin:14, accessReviewed:false, compatible:false, networkReady:false, evidenceAgeMin:6 })) {
  test('holds when reserve fails ' + key, async () => {
    const plan = structuredClone(sample)
    plan.options[1][key] = value
    const result = await rehearse(plan)
    assert.equal(result.status,'human_review')
    assert.equal(result.history[1].choice,-1)
    assert.ok(result.history[1].ballots.every(b => b.vote === 'challenge'))
  })
}
test('invalid, duplicate and missing evidence cannot earn a recommendation', async () => {
  for (const patch of [{target:'primary'}, {networkReady:'true'}, {extra:0}, {hosts:[]}, {restoreMin:-1},
    {restoreTested:undefined}]) {
    const plan = structuredClone(sample)
    Object.assign(plan.options[1],patch)
    await assert.rejects(rehearse(plan))
  }
})
