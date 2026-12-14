// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launch, newConsolePage, openPage, serveDist, SIZES } from './page-harness.mjs'

const browser = await launch()
const server = serveDist(3163)
const dir = mkdtempSync(join(tmpdir(), 'pools-'))
try {
  for (const [name, size] of Object.entries(SIZES)) {
    const writes = []
    const requests = []
    const agents = ['private-a', 'private-b'].map((name) => ({
      name,
      version: 'private-v',
      manifest: { warm_pool_size: 2, max_concurrent_sessions: 3 },
    }))
    const page = await newConsolePage(
      browser,
      name === 'phone' ? 'dark' : 'light',
      size,
      (path, req) => {
        if (req.method() !== 'GET') writes.push(path)
        if (path === '/agents') return { items: agents }
        if (path.endsWith('/warm-pool')) {
          const agent = path.split('/').at(-2)
          requests.push(agent)
          const info = { agent, agent_version: 'private-v' }
          if (agent === 'private-b' && requests.filter((n) => n === agent).length === 1)
            return { ...info, ready: 99 }
          return {
            ...info,
            ready: 1,
            claiming: 1,
            reconciling: 0,
            desired: 2,
            sandboxes: ['ready', 'claiming'].map((state) => ({
              ...info,
              state,
              sandbox_id: 'private-' + state,
              updated_at: '2025-01-01T00:00:00Z',
              claimed_by: state === 'claiming' ? 'private-session' : null,
            })),
          }
        }
      },
    )
    page.setDefaultTimeout(5000)
    const cdp = await page.createCDPSession()
    await cdp.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: dir })
    await openPage(page, 'agents/pools', 3163, 700)
    const click = (label) =>
      page.evaluate(
        (label) =>
          Array.from(document.querySelectorAll('button'))
            .find((b) => b.textContent === label)
            .click(),
        label,
      )
    assert.deepEqual(requests, [])
    await click('Check 2 agents')
    await page.waitForFunction(() => document.body.innerText.includes('Retry missing (1)'))
    await click('Retry missing (1)')
    await page.waitForFunction(() => document.body.innerText.includes('2 of 2 verified'))
    assert.deepEqual(requests.sort(), ['private-a', 'private-b', 'private-b'])
    await page.click('.ap-page article summary')
    await page.waitForSelector('a[href="/app/runs/private-session"]')
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await click('Export aggregate counts')
    const file = join(dir, 'agent-pool-summary.json')
    for (let i = 0; i < 50 && !existsSync(file); i++)
      await new Promise((resolve) => setTimeout(resolve, 100))
    const raw = readFileSync(file, 'utf8')
    assert.doesNotMatch(raw, /private/)
    const data = JSON.parse(raw)
    assert.equal(data.warm, 2)
    assert.equal(data.cold, 4)
    assert.equal(data.excess, 4)
    assert.equal(data.slow, 2)
    rmSync(file)
    assert.deepEqual(writes, [])
    await page.close()
    console.log(name, 'agent pools passed')
  }
} finally {
  await browser.close()
  server.close()
  rmSync(dir, { recursive: true, force: true })
}
