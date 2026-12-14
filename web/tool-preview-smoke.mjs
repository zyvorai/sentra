// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launch, newConsolePage, openPage, serveDist, SIZES } from './page-harness.mjs'

const browser = await launch()
const server = serveDist(3162)
const dir = mkdtempSync(join(tmpdir(), 'tools-'))
try {
  for (const [name, size] of Object.entries(SIZES)) {
    const writes = []
    const serverPath = '/agent/tool-servers'
    const page = await newConsolePage(
      browser,
      name === 'phone' ? 'dark' : 'light',
      size,
      (path, req) => {
        if (req.method() !== 'GET') writes.push(path)
        if (path === serverPath)
          return {
            items: [
              {
                name: 'private',
                url: 'https://private.example',
                tools: ['read_a', 'read_b'],
                rules: [{ tool: 'read_*', action: 'require_justification' }],
                dry_run: true,
              },
            ],
          }
        if (path === serverPath + '/private/pins') return { tools: [] }
        if (path === serverPath + '/private/dry-run')
          return {
            server: 'private',
            would_have_blocked: 5,
            by_tool: { read_a: 5 },
            items: [
              {
                at: 'now',
                tool: 'read_a',
                session_id: 'private-id',
                would: 'would_require_justification',
              },
            ],
          }
      },
    )
    page.setDefaultTimeout(5000)
    const cdp = await page.createCDPSession()
    await cdp.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: dir })
    await openPage(page, 'tools', 3162, 700)
    await page.click('[aria-label="Edit rules for private"]')
    await page.waitForSelector('a[href="/app/runs/private-id"]')
    const click = (label) =>
      page.evaluate(
        (label) =>
          Array.from(document.querySelectorAll('button'))
            .find((b) => b.textContent === label)
            .click(),
        label,
      )
    await page.select('[aria-label="Action for rule 1"]', 'deny')
    await page.waitForFunction(() => document.body.innerText.includes('2 of 2 tools change behavior'))
    await click('Valid reason')
    assert.ok(
      await page.evaluate(() =>
        [...document.querySelectorAll('.tp-preview')].every((el) => el.scrollWidth <= el.clientWidth),
      ),
    )
    await click('Export all preview counts')
    const file = join(dir, 'tool-policy-impact.json')
    for (let i = 0; i < 50 && !existsSync(file); i++)
      await new Promise((resolve) => setTimeout(resolve, 100))
    const raw = readFileSync(file, 'utf8')
    assert.doesNotMatch(raw, /private|read_/)
    const data = JSON.parse(raw)
    assert.equal(data.saved.justified, 2)
    assert.equal(data.draft.logDeny, 2)
    rmSync(file)
    await click('Reset draft')
    await page.waitForFunction(() => document.body.innerText.includes('0 of 2 tools change behavior'))
    assert.deepEqual(writes, [])
    await page.close()
    console.log(name, 'tool preview passed')
  }
} finally {
  await browser.close()
  server.close()
  rmSync(dir, { recursive: true, force: true })
}
