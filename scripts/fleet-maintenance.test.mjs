// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import test from 'node:test'
import assert from 'node:assert/strict'
import { schedule } from './fleet-maintenance.mjs'

const targets = ['a','b','c']
function report(masks, proposed=masks) {
  const outcome = mask => ({
    target:targets.find((_,i) => mask & (1 << i)) ?? null,
    sites:targets.map((target,i) => ({target,issues:mask & (1 << i) ? [] : ['unready']}))
  })
  return {intervals:masks.map((mask,from) => ({from,to:from+1,
    baseline:outcome(mask),proposed:outcome(proposed[from])}))}
}
const job = (target,duration=2,earliest=0,deadline=4) => ({target,duration,earliest,deadline})
const policy = {cooldown:0,jobs:[job('a'),job('b')]}

test('schedule urgent job first and merge readiness across changes in preference',()=>{
  const result = schedule(policy,report([5,1,2,2],[5,1,6,4]))
  assert.deepEqual(result.proposed.steps,[
    {target:'b',fallback:'a',from:0,to:2},
    {target:'a',fallback:'c',from:2,to:4}
  ])
  assert.equal(result.baseline.finish,4)
})

test('reject a fallback switch mid-drain and separate current from proposed coverage',()=>{
  const result = schedule({cooldown:0,jobs:[job('a')]},report([2,4,2,4],[2,6,2,4]))
  assert.equal(result.baseline.status,'no-fallback')
  assert.equal(result.baseline.options[0].longest,1)
  assert.equal(result.proposed.finish,2)
})

test('outside coverage gaps, timing collisions and exact cooldown boundaries',()=>{
  const cfg = {cooldown:1,jobs:[job('a',1,1,2),job('b',1,3,4)]}
  const result = schedule(cfg,report([0,7,7,7],[7,7,7,7]))
  assert.deepEqual(result.baseline.gaps,[{from:0,to:1}])
  assert.equal(result.proposed.finish,4)
  cfg.cooldown++
  assert.equal(schedule(cfg,report([7,7,7,7])).proposed.status,'window-conflict')
})

test('reject ambiguous or unbounded policies',()=>{
  for (const jobs of [[],[job('x')],[job('a'),job('a')],[job('a',0)],
    [job('a',1.5)],[job('a',2,3)],[job('a',1,0,5)],[{...job('a'),extra:true}]])
    assert.throws(()=>schedule({...policy,jobs},report([7,7,7,7])))
  for (const cooldown of [-1,'1',5]) assert.throws(()=>schedule({...policy,cooldown},report([7,7,7,7])))
})

test('earliest finish matches brute force for all four-minute three-site timelines',()=>{
  for (let n=0;n<4096;n++) {
    const masks = [0,3,6,9].map(shift => (n >> shift) & 7)
    const cfg = {cooldown:1,jobs:[job('a',1),job('b',1),job('c',1)]}
    // Two jobs with different durations and a gap, or three back-to-back.
    if (n%2) cfg.jobs = [job('a',2),job('b',1)]
    else cfg.cooldown = 0
    function search(todo,ready) {
      let best = Infinity
      for (const j of todo) {
        for (let start=ready;start+j.duration<=4;start++) {
          const end = start+j.duration
          const possible = targets.some((t,i) => t !== j.target &&
            masks.slice(start,end).every(mask => mask & (1 << i)))
          if (possible) best = Math.min(best,todo.length === 1 ? end :
            search(todo.filter(other => other !== j),end+cfg.cooldown))
        }
      }
      return best
    }
    const expected = masks.includes(0) ? Infinity : search(cfg.jobs,0)
    assert.equal(schedule(cfg,report(masks)).proposed.finish ?? Infinity,expected,String(n))
  }
})
