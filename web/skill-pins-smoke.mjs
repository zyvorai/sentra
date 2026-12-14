// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launch, newConsolePage, openPage, serveDist, SIZES } from './page-harness.mjs'

const browser = await launch()
const server = serveDist(3165)
const dir = mkdtempSync(join(tmpdir(), 'skill-pins-'))
try {
  for (const [name, size] of Object.entries(SIZES)) {
    const writes = []
    const current = {
      name: 'notes',
      version: 'new',
      created_at: '2026-01-01',
      digest_sha256: 'abc',
      files: [{ path: 'SKILL.md', size: 8, executable: false }],
    }
    const old = {
      ...current,
      version: 'old',
      scope: 'team',
      files: [{ path: 'SKILL.md', size: 10, executable: false }],
    }
    const mock = (path, req) => {
      if (path === '/skills') return { items: [current] }
      if (path === '/skills/notes') return { current, versions: [current, old] }
      if (path === '/agent/tool-servers') return { items: [] }
      if (path === '/agents' && req.method() === 'GET') return { items: [] }
    }
    const page = await newConsolePage(
      browser,
      name === 'phone' ? 'dark' : 'light',
      size,
      (path, req) => {
        if (req.method() !== 'GET') {
          writes.push([path, req.method(), JSON.parse(req.postData())])
          return { name: 'example' }
        }
        if (path === '/sessions') return { items: [] }
        return mock(path, req)
      },
    )
    page.setDefaultTimeout(5000)
    await openPage(page, 'agents', 3165, 600)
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
    const click = async (label) => {
      await page.waitForFunction(
        (label) => Array.from(document.querySelectorAll('button')).some((b) => b.textContent === label),
        {},
        label,
      )
      await page.evaluate(
        (label) =>
          Array.from(document.querySelectorAll('button'))
            .find((b) => b.textContent === label)
            .click(),
        label,
      )
    }
    await click('Browse skills')
    await click('Inspect notes')
    await page.waitForSelector('.sk-panel .sk-panel select')
    await page.select('.sk-panel .sk-panel select', 'old')
    await page.waitForFunction(() => document.body.innerText.includes('File metadata changes · 1'))
    await click('Pin version')
    await page.waitForFunction(() => document.body.innerText.includes('Enter the agent skill scope'))
    assert.ok(await page.$eval('form button[type=submit]', (b) => b.disabled))
    assert.equal(writes.length, 0)
    await page.type('.sk-panel label input', 'staff')
    await page.waitForSelector('[aria-label="Deployment review"]')
    assert.ok(await page.$eval('form', (f) => f.scrollWidth <= f.clientWidth + 1))
    await page.click('form button[type=submit]')
    await page.waitForSelector('[aria-label="Deployment review"]', { hidden: true })
    assert.equal(writes.length, 1)
    const [path, method, body] = writes[0]
    assert.equal(path, '/agents')
    assert.equal(method, 'POST')
    assert.deepEqual(body.manifest.skills, ['notes@old'])
    assert.equal(body.manifest.skill_scope, 'staff')
    const tools = await newConsolePage(browser, 'light', size, (path, req) => {
      if (path === '/agents') return { items: [{ name: 'example', manifest: body.manifest }] }
      return mock(path, req)
    })
    tools.setDefaultTimeout(5000)
    await openPage(tools, 'tools', 3165, 600)
    await tools.waitForFunction(() => Array.from(document.querySelectorAll('button')).some(b => b.textContent === 'Check agent pins'))
    await tools.evaluate(() =>
      Array.from(document.querySelectorAll('button'))
        .find((b) => b.textContent === 'Check agent pins')
        .click(),
    )
    await tools.waitForFunction(() => document.body.innerText.includes('Different version · 1'))
    await tools.select('[aria-label="Pin status"]', 'different')
    assert.match(await tools.evaluate(() => document.body.innerText), /notes · old · Different version/)
    await tools.close()
    await page.close()
    console.log(name, 'skill pins passed')
  }
} finally {
  await browser.close()
  server.close()
  rmSync(dir, { recursive: true, force: true })
}
