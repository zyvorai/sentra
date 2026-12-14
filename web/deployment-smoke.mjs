// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launch, newConsolePage, openPage, serveDist, SIZES } from './page-harness.mjs'

const browser = await launch()
const server = serveDist(3164)
const dir = mkdtempSync(join(tmpdir(), 'deployment-'))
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
    await openPage(page, 'agents', 3164, 600)
    await page.waitForFunction(() => Array.from(document.querySelectorAll('button')).some(b => b.textContent.includes('Deploy agent')))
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
    await (await field('Owner')).type('Ops')
    await (await field('Guest runtime')).select('codex')
    await (await field('vCPUs')).type('4')
    await (await field('Memory')).type('8192')
    await (await field('GPUs')).type('1')
    await page.waitForFunction(() => document.body.innerText.includes('GPU passthrough requires'))
    assert.ok(await page.$eval('form button[type=submit]', (b) => b.disabled))
    assert.equal(writes.length, 0)
    await (await field('Cell backend')).select('qemu')
    await page.waitForSelector('[aria-label="Deployment review"]')
    assert.ok(await page.$eval('form', (f) => f.scrollWidth <= f.clientWidth + 1))
    await page.click('form button[type=submit]')
    await page.waitForSelector('[aria-label="Deployment review"]', { hidden: true })
    assert.equal(writes.length, 1)
    const [path, method, body] = writes[0]
    assert.equal(path, '/agents')
    assert.equal(method, 'POST')
    assert.equal(body.manifest.runtime, 'codex')
    assert.equal(body.manifest.gpus, 1)
    assert.equal(body.manifest.owner, 'Ops')
    assert.deepEqual(body.manifest.resources, { vcpus: 4, memory_mib: 8192 })
    assert.equal(Buffer.from(body.bundle_base64, 'base64').toString(), 'export default 1')
    await page.close()
    console.log(name, 'deployment passed')
  }
} finally {
  await browser.close()
  server.close()
  rmSync(dir, { recursive: true, force: true })
}
