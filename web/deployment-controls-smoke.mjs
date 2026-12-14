// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launch, newConsolePage, openPage, serveDist, SIZES } from './page-harness.mjs'

const browser = await launch()
const server = serveDist(3167)
const dir = mkdtempSync(join(tmpdir(), 'controls-'))
try {
  for (const [name, size] of Object.entries(SIZES)) {
    const writes = []
    const page = await newConsolePage(
      browser,
      name === 'phone' ? 'dark' : 'light',
      size,
      (path, req) => {
        if (req.method() !== 'GET') {
          writes.push([path, req.method(), JSON.parse(req.postData())])
          return { name: 'example' }
        }
        if (path === '/agents' || path === '/sessions') return { items: [] }
      },
    )
    page.setDefaultTimeout(5000)
    await openPage(page, 'agents', 3167, 600)
    await page.waitForFunction(() =>
      Array.from(document.querySelectorAll('button')).some((b) =>
        b.textContent.includes('Deploy agent'),
      ),
    )
    await page.evaluate(() =>
      Array.from(document.querySelectorAll('button'))
        .find((b) => b.textContent.includes('Deploy agent'))
        .click(),
    )
    await page.waitForSelector('[aria-label="Name"]')
    await page.type('[aria-label="Name"]', 'example')
    await page.type('[aria-label="Template"]', 'node')
    const file = join(dir, 'example.mjs')
    writeFileSync(file, 'export default 1')
    await (await page.$('input[type=file]')).uploadFile(file)
    const field = async (text) => {
      const el = await page.evaluateHandle(
        (t) =>
          Array.from(document.querySelectorAll('form fieldset label'))
            .find((l) => l.textContent.startsWith(t))
            .querySelector('input,select'),
        text,
      )
      return el.asElement()
    }
    const click = (label) =>
      page.evaluate(
        (t) =>
          Array.from(document.querySelectorAll('form button'))
            .find((b) => b.textContent.trim() === t)
            .click(),
        label,
      )
    await click('Add egress host')
    await page.type('input[placeholder="api.anthropic.com"]', 'docs.example')
    await page.click('.dc-controls summary')
    await click('Add host rule')
    await (await field('HTTP methods')).type('GET,HEAD')
    await page.type('.dc-controls textarea', '/docs/')
    await (await field('Maximum body')).type('500')
    await (await field('Unlisted hosts')).select('ask')
    await (await field('Personal data')).select('redact')
    await (await field('Prompt injection')).select('block')
    await (await field('Maximum brokered')).type('30')
    const repeats = await field('Repeated answers')
    await repeats.type('1')
    await page.waitForFunction(() => document.body.innerText.includes('Repeat threshold must'))
    assert.ok(await page.$eval('form button[type=submit]', (b) => b.disabled))
    assert.equal(writes.length, 0)
    await repeats.press('Backspace')
    await repeats.type('3')
    await page.waitForSelector('[aria-label="Deployment review"]')
    assert.match(await page.$eval('[aria-label="Deployment review"]', el => el.innerText), /docs\.example · GET, HEAD/)
    assert.ok(await page.$eval('form', (f) => f.scrollWidth <= f.clientWidth + 1))
    await page.click('form button[type=submit]')
    await page.waitForSelector('[aria-label="Deployment review"]', { hidden: true })
    assert.equal(writes.length, 1)
    const [path, method, body] = writes[0]
    assert.equal(path, '/agents')
    assert.equal(method, 'POST')
    assert.equal(body.manifest.egress_mode, 'ask')
    assert.deepEqual(body.manifest.guardrails, { injection: 'block', pii: 'redact' })
    assert.deepEqual(body.manifest.sequence, { max_tool_calls: 30, max_repeats: 3 })
    assert.deepEqual(body.manifest.egress_rules, [
      { host: 'docs.example', methods: ['GET', 'HEAD'], path_prefixes: ['/docs/'], max_body_bytes: 500 },
    ])
    await page.close()
    console.log(name, 'deployment controls passed')
  }
} finally {
  await browser.close()
  server.close()
  rmSync(dir, { recursive: true, force: true })
}
