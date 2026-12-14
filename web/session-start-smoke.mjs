// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import assert from 'node:assert/strict'
import { launch, newConsolePage, openPage, serveDist, SIZES } from './page-harness.mjs'
const browser = await launch()
const server = serveDist(3168)
try {
  for (const [name, size] of Object.entries(SIZES)) {
    const writes = []
    const agent = {
      name: 'helper',
      version: 'live',
      manifest: {
        template: 'node',
        runtime: 'codex',
        home_volume: { per_user: true },
        egress_allow_hosts: ['github.com'],
      },
      created_at: new Date().toISOString(),
    }
    const session = {
      id: 'sample',
      agent: 'helper',
      agent_version: 'live',
      input: { task: 'example' },
      status: 'completed',
      created_at: agent.created_at,
      updated_at: agent.created_at,
      start_policy: 'cold-only',
      start_mode: 'cold',
      startup_ms: 45,
    }
    const page = await newConsolePage(
      browser,
      name === 'phone' ? 'dark' : 'light',
      size,
      (path, req) => {
        if (req.method() !== 'GET') {
          assert.equal(path, '/sessions')
          writes.push(JSON.parse(req.postData()))
          return session
        }
        if (path === '/agents') return { items: [agent] }
        if (path === '/agents/helper') return agent
        if (path === '/sessions') return { items: [] }
        if (path === '/sessions/sample') return session
      },
    )
    page.setDefaultTimeout(6000)
    const click = async (label) => {
      await page.waitForFunction(
        (t) =>
          Array.from(document.querySelectorAll('button')).some(
            (b) => b.textContent.trim() === t && !b.disabled,
          ),
        {},
        label,
      )
      await page.evaluate(
        (t) =>
          Array.from(document.querySelectorAll('button'))
            .find((b) => b.textContent.trim() === t)
            .click(),
        label,
      )
    }
    await openPage(page, 'agents', 3168, 700)
    await click('Run')
    await page.waitForSelector('[aria-label="Run user ID"]')
    assert.equal(writes.length, 0)
    await page.type('[aria-label="Run user ID"]', 'owner')
    await page.type('[aria-label="Run lifetime"]', '90')
    await page.select('[aria-label="Start policy"]', 'cold-only')
    await page.type('[aria-label="Run input"]', '{"task":"example"}')
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await click('Start configured run')
    await page.waitForSelector('#rerun-title')
    assert.equal(writes[0].user_id, 'owner')
    assert.deepEqual(writes[0].input, { task: 'example' })
    assert.equal(writes[0].ttl_seconds, 90)
    assert.equal(writes[0].start_policy, 'cold-only')
    assert.match(await page.evaluate(() => document.body.innerText), /45 ms startup/)
    await page.waitForSelector('[aria-label="Run user ID"]')
    assert.equal(await page.$eval('[aria-label="Run user ID"]', (el) => el.value), '')
    await page.type('[aria-label="Run user ID"]', 'owner')
    await click('Start run again')
    await page.waitForFunction(
      () =>
        document.querySelector('#rerun-title') &&
        !document.querySelector('[aria-label="Run user ID"]').disabled,
    )
    await openPage(page, 'launch', 3168, 700)
    await page.waitForSelector('[aria-label="Run user ID"]')
    await page.type('[aria-label="Run user ID"]', 'coder')
    await page.type('input[inputmode="url"]', 'https://github.com/example/app')
    await page.type('form textarea', 'Improve the project documentation')
    await click('Launch')
    await page.waitForSelector('#rerun-title')
    assert.equal(writes.length, 3)
    assert.equal(writes[1].user_id, 'owner')
    assert.equal(writes[2].user_id, 'coder')
    assert.equal(new Set(writes.map((r) => r.request_id)).size, 3)
    await page.close()
    const regular = await newConsolePage(browser, 'light', size, (path, req) => {
      if (path === '/auth/me') return { id: 'viewer', username: 'viewer', role: 'user' }
      if (path === '/agents')
        return { items: [{ ...agent, manifest: { template: 'node', warm_pool_size: 2 } }] }
      if (path === '/sessions' && req.method() === 'POST') {
        writes.push(JSON.parse(req.postData()))
        return session
      }
      if (path === '/sessions') return { items: [] }
      if (path === '/sessions/sample') return session
      if (path === '/agents/helper') return agent
    })
    regular.setDefaultTimeout(6000)
    await openPage(regular, 'agents', 3168, 700)
    await regular.waitForFunction(() =>
      Array.from(document.querySelectorAll('button')).some((b) => b.textContent === 'Run options'),
    )
    await regular.evaluate(() =>
      Array.from(document.querySelectorAll('button'))
        .find((b) => b.textContent === 'Run options')
        .click(),
    )
    await regular.waitForSelector('[aria-label="Start policy"]')
    assert.equal(await regular.$('[aria-label="Run user ID"]'), null)
    await regular.select('[aria-label="Start policy"]', 'require-warm')
    await regular.select('[aria-label="Input format"]', 'text')
    await regular.type('[aria-label="Run input"]', 'Example task')
    await regular.evaluate(() =>
      Array.from(document.querySelectorAll('button'))
        .find((b) => b.textContent === 'Start configured run')
        .click(),
    )
    await regular.waitForFunction(() => location.pathname.endsWith('/sample'))
    assert.equal(writes.length, 4)
    assert.equal(writes[3].input, 'Example task')
    assert.equal(writes[3].start_policy, 'require-warm')
    assert.ok(!('user_id' in writes[3]))
    await regular.close()
    console.log(name, 'session options passed')
  }
} finally {
  await browser.close()
  server.close()
}
