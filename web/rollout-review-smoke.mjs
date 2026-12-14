// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launch, newConsolePage, openPage, serveDist, SIZES } from './page-harness.mjs'

const browser = await launch()
const server = serveDist(3160)
const dir = mkdtempSync(join(tmpdir(), 'rollout-'))
try {
  for (const [name, size] of Object.entries(SIZES)) {
    const writes = []
    const runs = Array.from({ length: 40 }, (_, i) => ({
      id: 'private-' + i,
      agent: 'private-agent',
      agent_version: i < 20 ? 'private-base' : 'private-next',
      created_at: new Date(Date.now() - 60000).toISOString(),
      status: 'completed',
      input: 'private',
    }))
    const votes = runs.map((r) => ({
      ...r,
      session_id: r.id,
      rating: r.agent_version === 'private-base' ? 'up' : 'down',
      note: 'private',
    }))
    const page = await newConsolePage(
      browser,
      name === 'phone' ? 'dark' : 'light',
      size,
      (path, req) => {
        if (req.method() !== 'GET') writes.push(path)
        if (path === '/sessions') return { items: runs }
        if (path === '/agent/feedback') return { items: votes }
      },
    )
    page.setDefaultTimeout(5000)
    const cdp = await page.createCDPSession()
    await cdp.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: dir })
    await openPage(page, 'runs/rollout', 3160, 700)
    const selects = await page.$$('.ro-fields select')
    await selects[2].select('private-base')
    await selects[3].select('private-next')
    const status = () => page.$eval('.ro-page [role=status]', (el) => el.textContent)
    assert.equal(await status(), 'Review regression')
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    const click = (label) =>
      page.evaluate(
        (label) =>
          Array.from(document.querySelectorAll('.ro-page button'))
            .find((b) => b.textContent === label)
            .click(),
        label,
      )
    await click('Export anonymous summary')
    const file = join(dir, 'rollout-review.json')
    for (let i = 0; i < 50 && !existsSync(file); i++)
      await new Promise((resolve) => setTimeout(resolve, 100))
    const raw = readFileSync(file, 'utf8')
    assert.doesNotMatch(raw, /private/)
    assert.equal(JSON.parse(raw).candidate.issues, 20)
    rmSync(file)
    await click('Swap versions')
    await page.waitForFunction(
      () => document.querySelector('.ro-page [role=status]')?.textContent === 'Within tolerances',
    )
    assert.deepEqual(writes, [])
    await page.close()
    console.log(name, 'rollout passed')
  }
} finally {
  await browser.close()
  server.close()
  rmSync(dir, { recursive: true, force: true })
}
