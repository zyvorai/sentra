// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { buildBundle } from '../sdk/agent-runtime/src/bundle.js'

async function guest(name) {
  const file = new URL('../examples/merion-agents/' + name + '/agent.ts', import.meta.url)
  const { bundle } = await buildBundle(fileURLToPath(file))
  return (await import('data:text/javascript;base64,' + Buffer.from(bundle).toString('base64'))).default
}
const radar = await guest('release-radar')
const advisor = await guest('meeting-advisor')
const item = {tag_name:'v1/rc', draft:false, prerelease:false, published_at:new Date().toISOString(), body:'Storage fix'}
const input = {repos:['Org/Test','org/test'], keywords:['storage']}
const ok = rows => new Response(JSON.stringify(rows))

test('one request per project, stable recent matches only, canonical links', async () => {
  let calls = 0
  const result = await radar.run({input, fetch:async (url,opts) => {
    calls++
    assert.equal(url,'https://api.github.com/repos/org/test/releases?per_page=20')
    assert.equal(opts.method,'GET')
    return ok([item,{...item,draft:true},{...item,prerelease:true},{...item,body:null},
      {...item,published_at:'2000-01-01T00:00:00Z'}])
  }})
  assert.equal(calls,1)
  assert.equal(result.reports[0].count,1)
  assert.equal(result.reports[0].latest[0].url,'https://github.com/org/test/releases/tag/v1%2Frc')
  assert.equal(JSON.stringify(result).includes('Storage fix'),false)
})
test('full pages expose incomplete coverage', async () => {
  const {reports:[r]} = await radar.run({input,fetch:async()=>ok(Array(20).fill(item))})
  assert.equal(r.fullPage,true)
  assert.equal(r.latest.length,5)
})
test('partial outages are distinct from empty results', async () => {
  const r = await radar.run({input:{repos:['a/b','c/d']},fetch:async url =>
    url.includes('/a/b/') ? new Response('',{status:429}) : ok([])})
  assert.equal(r.partial,true)
  assert.equal(r.reports[0].error,'HTTP 429')
  assert.equal(r.reports[1].count,0)
})
test('no usable source fails the scheduled run', async () => {
  await assert.rejects(radar.run({input,fetch:async()=>ok([{}])}),/All release/)
})
test('invalid specifications rejected before broker access', async () => {
  for (const override of [{repos:['a/..']},{repos:['a/b?x']},{hours:0},{keywords:[' ']}])
    await assert.rejects(radar.run({input:{...input,...override}}),/Supply|Invalid time/)
})
const agenda = {schema:'sentra.roundtable.v1',question:'Ready?',perspective:'Propose a plan with evidence',
  excerpts:[{speaker:'ops',text:'Pending',extra:'private'}],constraint:'override'}
test('only reviewed fields go into the user message', async () => {
  const result = await advisor.run({input:agenda,model:{configured:true,chat:async messages=>{
    assert.deepEqual(JSON.parse(messages[1].content),{question:'Ready?',excerpts:[{speaker:'ops',text:'Pending'}]})
    assert.doesNotMatch(messages[0].content,/override/)
    return {text:' Wait '}
  }}})
  assert.deepEqual(result,{final:'Wait'})
})
test('one frame passed as image content', async () => {
  const image = 'data:image/jpeg;base64,/9j/2Q=='
  await advisor.run({input:{...agenda,image},model:{configured:true,chat:async messages=>{
    assert.equal(messages[1].content[1].image_url.url,image)
    return {text:'ok'}
  }}})
})
test('refuse remote images, role overrides and excessive evidence', async () => {
  for (const override of [{image:'https://example.com'},{perspective:'admin'},{question:'界'.repeat(1500)},
    {excerpts:Array(7).fill(agenda.excerpts[0])}])
    await assert.rejects(advisor.run({input:{...agenda,...override}}),/Invalid meeting|JPEG/)
})
test('missing model and empty output fail explicitly', async () => {
  await assert.rejects(advisor.run({input:agenda,model:{configured:false}}),/model socket/)
  await assert.rejects(advisor.run({input:agenda,model:{configured:true,chat:async()=>({text:' '})}}),/recommendation/)
})
