// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import assert from 'node:assert/strict'
import { launch, newConsolePage, openPage, serveDist, SIZES } from './page-harness.mjs'

const server = serveDist(3179)
const browser = await launch()
try {
  for (const [name, size] of Object.entries(SIZES)) {
    const now = Date.now()
    const items = ['running', 'running', 'hibernated', 'hibernating', 'running'].map((status, i) => ({
      id: 'run-' + i,
      agent: 'review',
      agent_version: 'v1',
      user_id: 'agent-user',
      sandbox_id: 'vm-' + i,
      status,
      created_at: new Date(now - 3600000).toISOString(),
      updated_at: new Date(now - 30000).toISOString(),
      last_event_seq: 5,
      sandbox_released: false,
      expires_at: i === 4 ? new Date(now - 60000).toISOString() : null,
    }))
    const writes = []
    let viewer = false
    const page = await newConsolePage(
      browser,
      name === 'phone' ? 'dark' : 'light',
      size,
      (path, req) => {
        if (viewer && path === '/auth/me')
          return { id: 'viewer-id', username: 'observer', role: 'viewer', tenant: null }
        if (path === '/sessions') return { items }
        const row = items.find((s) => s.id === path.split('/')[2])
        if (req.method() !== 'GET') {
          writes.push([req.method(), path, req.postData()])
          if (path === '/sessions/run-0/hibernate') row.status = 'hibernated'
          else if (path === '/sessions/run-2/resume') row.status = 'running'
          else return {}
        }
        if (path.startsWith('/sessions/') && row) return row
      },
    )
    page.setDefaultTimeout(5000)
    const contains = (label) =>
      page.waitForFunction(
        (label) => document.querySelector('.insights')?.innerText.includes(label),
        {},
        label,
      )
    const click = (label) =>
      page.evaluate((label) => {
        const b = Array.from(document.querySelectorAll('.insights button')).find(
          (b) => b.textContent === label && !b.disabled,
        )
        if (!b) throw new Error('Missing button ' + label)
        b.click()
      }, label)
    await openPage(page, 'runs/power', 3179, 700)
    await contains('2 matches')
    await click('Select visible (2)')
    await page.type('.insights input[type=search]', 'run-0')
    await contains('1 selected outside this view')
    await click('Review selection (2)')
    await contains('2 ready')
    assert.deepEqual(writes, [])
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await click('Edit selection')
    await click('Review selection (2)')
    await contains('2 ready')
    items[1].last_event_seq++
    await click('Confirm hibernate (2)')
    await contains('1 confirmed · 1 skipped')
    await contains('Session changed since selection')
    assert.deepEqual(writes, [['POST', '/sessions/run-0/hibernate', '{}']])
    await click('Refresh for another batch')
    await contains('0 selected')
    await page.select('.insights select', 'resume')
    await contains('2 matches')
    await page.click('input[aria-label="Select run-2"]')
    await click('Review selection (1)')
    await contains('1 ready')
    await click('Confirm resume (1)')
    await contains('Confirmed running')
    assert.deepEqual(writes.at(-1), ['POST', '/sessions/run-2/resume', '{}'])
    assert.equal(writes.length, 2)
    viewer = true
    await openPage(page, 'runs/power', 3179, 700)
    await contains('Read-only access')
    assert.equal(await page.$('.insights input[aria-label^="Select "]'), null)
    assert.doesNotMatch(
      await page.$eval('.insights', (el) => el.innerText),
      /Review selection|Confirm resume/,
    )
    assert.equal(writes.length, 2)
    await page.close()
    console.log(name, 'session power passed')
  }
} finally {
  await browser.close()
  server.close()
}
