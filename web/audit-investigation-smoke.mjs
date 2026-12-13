// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import assert from 'node:assert/strict'
import { launch, newConsolePage, openPage, serveDist, SIZES } from './page-harness.mjs'

const browser = await launch()
const server = serveDist(3144)
const id = '16c0eb3f-2b18-41c8-8f2a-1309a8bf1233'
const second = '2b1f9d60-7c3a-4e55-9a10-5d2a9b7c1e01'
const items = Array.from({ length: 500 }, (_,i) => ({
  seq: i + 1, session_id: id, action: i ? 'model.call' : 'session.created', phase: i ? 'Performed' : 'Planned',
  at: new Date(Date.now() - (500 - i) * 1000).toISOString(), hash: String(i + 1), prev_hash: String(i),
}))
try {
  for (const [name, size] of Object.entries(SIZES)) {
    const requests = []
    const page = await newConsolePage(browser, name === 'phone' ? 'dark' : 'light', size, (path, req) => {
      if (path !== '/audit/agent-actions') return
      const params = new URL(req.url()).searchParams
      requests.push([req.method(), params.get('session_id'), params.get('limit')])
      return { items, chain: { chain_ok: true, entries: 500 } }
    })
    page.setDefaultTimeout(5000)
    await openPage(page, 'agent-audit', 3144, 700)
    const click = async text => {
      for (const el of await page.$$('.ai-journal button')) {
        if (await el.evaluate((b, label) => b.innerText.trim() === label, text)) return el.click()
      }
      assert.fail('Missing ' + text)
    }
    await page.waitForSelector('.ai-journal tbody tr')
    assert.equal((await page.$$('.ai-journal tbody tr')).length, 50)
    await click('Next')
    await page.waitForSelector('[aria-label="Inspect entry 450"]')
    assert.match(await page.$eval('.ai-journal', el => el.innerText), /Resume live updates/)
    await page.type('.ai-journal input[type=search]', 'session.created')
    await page.click('[aria-label="Inspect entry 1"]')
    assert.match(await page.$eval('.ai-review', el => el.innerText), /model.call/)
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await page.click('.ai-entry a[href*="session_id"]')
    await page.waitForSelector('[aria-label="Inspect entry 500"]')
    assert.deepEqual(requests, [['GET', null, '500'], ['GET', id, '500']])
    await page.close()
    console.log(name, 'audit passed')
  }
  const calls = []
  const member = await newConsolePage(browser, 'light', SIZES.desktop, (path, req) => {
    if (path === '/auth/me') return { id: 'member', username: 'member', role: 'user', tenant: null }
    if (path !== '/audit/agent-actions') return
    calls.push(new URL(req.url()).searchParams.get('session_id'))
    return { items: items.slice(0,1), chain: { chain_ok: true } }
  })
  member.setDefaultTimeout(5000)
  await openPage(member, 'agent-audit', 3144, 700)
  assert.deepEqual(calls, [])
  const scope = '.ai-journal > label select'
  await member.select(scope, id)
  await member.waitForSelector('[aria-label="Inspect entry 1"]')
  await member.select(scope, second)
  await member.waitForFunction(() => document.body.innerText.includes('did not match'))
  assert.equal((await member.$$('.ai-journal tbody tr')).length, 0)
  assert.deepEqual(calls, [id, second])
  console.log('member scope passed')
} finally {
  await browser.close()
  server.close()
}
