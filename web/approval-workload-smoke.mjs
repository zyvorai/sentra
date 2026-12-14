// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launch, newConsolePage, openPage, serveDist, SIZES } from './page-harness.mjs'

const browser = await launch()
const server = serveDist(3178)
const dir = mkdtempSync(join(tmpdir(), 'workload-'))
try {
  for (const [name, size] of Object.entries(SIZES)) {
    const writes = []
    const now = Date.now()
    const request = {
      id: 'private-a&b',
      session_id: 'private-session',
      kind: 'egress',
      status: 'pending',
      prompt: 'private-prompt',
      created_at: new Date(now - 7200000).toISOString(),
    }
    const history = {
      ...request,
      id: 'private-old',
      status: 'approved',
      decided_at: new Date(now - 1000).toISOString(),
      apply_error: 'private-error',
    }
    const session = {
      id: 'private-session',
      agent: 'private-agent',
      expires_at: new Date(now + 600000).toISOString(),
      status: 'running',
    }
    let mode = 'ok'
    const page = await newConsolePage(
      browser,
      name === 'phone' ? 'dark' : 'light',
      size,
      (path, req) => {
        if (req.method() !== 'GET') writes.push(path)
        if (path === '/sessions') return mode === 'partial' ? {} : { items: [session] }
        if (path === '/approvals')
          return mode === 'fail'
            ? {}
            : {
                items: [
                  request,
                  history,
                  {
                    ...request,
                    id: 'unrelated',
                    session_id: 'other',
                    created_at: new Date(now).toISOString(),
                    prompt: 'other-prompt',
                  },
                ],
              }
      },
    )
    page.setDefaultTimeout(5000)
    const cdp = await page.createCDPSession()
    await cdp.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: dir })
    await openPage(page, 'approvals/workload', 3178, 700)
    const click = (label) =>
      page.evaluate(
        (label) =>
          Array.from(document.querySelectorAll('.insights button'))
            .find((b) => b.textContent === label)
            .click(),
        label,
      )
    const includes = (label) =>
      page.waitForFunction((label) => document.body.innerText.includes(label), {}, label)
    await includes('2 pending · 1 at or over target')
    await click('Due soon · 1')
    await includes('Due soon · 1 requests')
    await click('Reset filters')
    await includes('All pending · 2 requests')
    await page.select('.insight-fields select', JSON.stringify('private-agent'))
    await includes('1 pending · 1 at or over target')
    await page.click('.insights summary')
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await click('Export aggregate JSON')
    const file = join(dir, 'sentra-approval-workload.json')
    for (let i = 0; i < 50 && !existsSync(file); i++)
      await new Promise((resolve) => setTimeout(resolve, 100))
    const raw = readFileSync(file, 'utf8')
    assert.doesNotMatch(raw, /private|egress/)
    const data = JSON.parse(raw)
    assert.equal(data.current.failed, 1)
    assert.equal(data.counts.soon, 1)
    rmSync(file)
    mode = 'fail'
    await click('Refresh')
    await includes('Showing the previous snapshot.')
    mode = 'partial'
    await click('Refresh')
    await includes('Sessions unavailable.')
    await includes('2 pending · 1 at or over target')
    mode = 'ok'
    await page.click('.insights a[href="/app/approvals?request=private-a%26b"]')
    await includes('private-prompt')
    assert.ok(
      !(await page.evaluate(() => document.querySelector('.aq').innerText.includes('other-prompt'))),
    )
    await page.click('.aq .sn-appr-head button')
    await page.waitForSelector('.aq-review')
    Object.assign(request, history, { id: request.id })
    await page.evaluate(() =>
      Array.from(document.querySelectorAll('.aq button'))
        .find((b) => b.textContent === 'Refresh')
        .click(),
    )
    await includes('Change not applied')
    assert.equal(await page.$('.aq-review'), null)
    assert.deepEqual(writes, [])
    await page.close()
    console.log(name, 'approval workload passed')
  }
} finally {
  await browser.close()
  server.close()
  rmSync(dir, { recursive: true, force: true })
}
