// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launch, newConsolePage, openPage, serveDist, SIZES } from './page-harness.mjs'

const dir = mkdtempSync(join(tmpdir(),'release-'))
const server = serveDist(3153)
const browser = await launch()
try {
  for (const [name,size] of Object.entries(SIZES)) {
    let switched = false
    const writes = []
    const agent = 'invoice-check'
    const record = version => ({
      name:agent,version,manifest:{template:'node',credentials:[version+'-private'],
        max_concurrent_sessions:version==='first'?2:5,skills:['private-skill@'+version],
        resources:{vcpus:2,memory_mib:512},egress_rules:version==='first'?[]:[{host:'private.example',methods:['GET']}] },
      digest_sha256:version,created_at:new Date().toISOString(),
    })
    const page = await newConsolePage(browser,name==='phone'?'dark':'light',size,(path,req) => {
      if (req.method() !== 'GET') writes.push(path)
      if (path === '/agent/agents/invoice-check/versions') return {
        live:switched?'second':'first', items:[record('first'),record('second'),record('third')],
      }
      if (path === '/sessions') return {items:[{agent,agent_version:'third',id:'private-session',status:'hibernated',created_at:'2024-01-01'}]}
      if (path === '/skills/private-skill') return {
        current:{name:'private-skill',version:'second',files:[]},
        versions:[{name:'private-skill',version:'first',files:[]}],
      }
      if (path === '/agent/schedules') return {}
      if (path === '/agent/shadow-runs') return {items:[{
        id:'replay',agent,candidate_version:'second',status:'done',total:1,started_at:new Date().toISOString(),
        items:[{baseline_version:'first',baseline_session:'private-source',candidate_session:'private-target',
          verdict:'regressed',baseline_status:'completed',candidate_status:'failed'}],
      }]}
    })
    page.setDefaultTimeout(5000)
    const cdp = await page.createCDPSession()
    await cdp.send('Page.setDownloadBehavior',{behavior:'allow',downloadPath:dir})
    await openPage(page,'agents',3153,750)
    const click = async (selector,label) => {
      for (const el of await page.$$(selector)) {
        if (await el.evaluate((e,t) => e.innerText.trim()===t,label)) return el.click()
      }
      assert.fail('Missing '+label)
    }
    await page.waitForSelector('.sn-cards button')
    const buttons = await page.$$('.sn-cards button')
    for (const button of buttons) {
      if (await button.evaluate(e => e.innerText.trim()==='Versions' &&
        e.closest('li').querySelector('h2').innerText==='invoice-check')) {
        await button.click()
        break
      }
    }
    const selector = 'a[href*="release-review?agent=invoice-check&version=second"]'
    await page.waitForSelector(selector)
    await page.click(selector)
    await page.waitForSelector('.rr-page .rr-panel')
    const body = () => page.$eval('.rr-page',e => e.innerText)
    assert.match(await body(),/Schedule inventory unavailable/)
    assert.match(await body(),/1 regressions/)
    assert.match(await body(),/first-private/)
    assert.ok(await page.$('.rr-page a[href*="compare?a=private-source"]'))
    assert.match(await body(),/Rollback starts above cap · 1/)
    await click('.rr-page button','Verify skill pins')
    await page.waitForFunction(()=>document.body.innerText.includes('2 references checked'))
    assert.match(await body(),/Historical/)
    await click('.rr-page button','Show rollback')
    assert.match(await body(),/Removed request rule/)
    await page.type('.rr-page input[type=search]', 'private.example')
    assert.match(await body(),/1 change shown/)
    const check = '.rr-page section:last-child input'
    await page.click(check)
    assert.match(await body(),/1\/5/)
    await page.select('.rr-options select','30')
    assert.match(await body(),/0\/5/)
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await click('.rr-page button','Download release review')
    const file = join(dir,'release-review.json')
    for (let i=0;i<50 && !existsSync(file);i++) await new Promise(resolve => setTimeout(resolve,50))
    const text = readFileSync(file,'utf8')
    assert.doesNotMatch(text,/private-source|private-target|first-private|second-private|invoice-check|private-skill|private.example|private-session/)
    assert.equal(JSON.parse(text).days,30)
    rmSync(file)
    switched = true
    await click('.rr-page button','Refresh snapshot')
    await page.waitForSelector('.rr-page [role="alert"]')
    assert.match(await body(),/already live/)
    assert.equal(await page.$('.rr-panel'),null)
    assert.deepEqual(writes,[])
    await page.close()
    console.log(name,'release review passed')
  }
} finally {
  await browser.close()
  server.close()
  rmSync(dir,{recursive:true,force:true})
}
