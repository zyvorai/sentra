// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launch, newConsolePage, openPage, serveDist, SIZES } from './page-harness.mjs'
const browser = await launch()
const server = serveDist(3166)
const dir = mkdtempSync(join(tmpdir(), 'skill-publish-'))
try {
  const file = join(dir, 'helper')
  writeFileSync(file, Buffer.from([0, 255, 128]))
  for (const [name, size] of Object.entries(SIZES)) {
    const writes = []
    let current
    const page = await newConsolePage(
      browser,
      name === 'phone' ? 'dark' : 'light',
      size,
      (path, req) => {
        if (path === '/agent/tool-servers') return { items: [] }
        if (req.method() !== 'GET') writes.push([path, req.method(), JSON.parse(req.postData())])
        if (path === '/skills') {
          if (req.method() === 'POST') {
            current = {
              name: 'notes',
              version: 'fd3cdee9aeca',
              scope: 'team',
              files: [],
              digest_sha256: 'fd3cdee9aecab2d5d3592c44faf033245de8a3cbe5b2bde0ceb312063855429e',
            }
            return current
          }
          return { items: current ? [current] : [] }
        }
      },
    )
    page.setDefaultTimeout(6000)
    await openPage(page, 'tools', 3166, 700)
    const click = async (label) => {
      await page.waitForFunction(
        (t) =>
          Array.from(document.querySelectorAll('button')).some(
            (b) => b.textContent === t && !b.disabled,
          ),
        {},
        label,
      )
      await page.evaluate(
        (t) =>
          Array.from(document.querySelectorAll('button'))
            .find((b) => b.textContent === t)
            .click(),
        label,
      )
    }
    await click('Publish a skill')
    const selector = '[aria-label="Skill publisher"]'
    const inputs = await page.$$(selector + ' input')
    await inputs[0].type('notes')
    await inputs[1].type('team')
    await page.type(selector + ' textarea', '# Café')
    await (await page.$(selector + ' input[type=file]')).uploadFile(file)
    const path = await page.waitForSelector(selector + ' div input.input-field')
    await path.click({ clickCount: 3 })
    await path.press('Home')
    await path.type('bin/')
    await page.click(selector + ' input[type=checkbox]')
    await click('Review bundle')
    await page.waitForFunction(() => document.body.innerText.includes('notes@fd3cdee9aeca'))
    assert.equal(writes.length, 0)
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    current = { name: 'notes', version: 'other', files: [], digest_sha256: 'other' }
    await click('Publish version')
    await page.waitForFunction(() => document.body.innerText.includes('current skill changed'))
    assert.equal(writes.length, 0)
    await click('Review bundle')
    await click('Publish version')
    await page.waitForFunction(() => document.body.innerText.includes('Digest verified'))
    assert.equal(writes.length, 1)
    const [url, method, body] = writes[0]
    assert.equal(url, '/skills')
    assert.equal(method, 'POST')
    assert.deepEqual(body.files[1], { path: 'bin/helper', executable: true, content_base64: 'AP+A' })
    await page.close()
    console.log(name, 'publication passed')
  }
  const reader = await newConsolePage(browser, 'light', SIZES.desktop, (p) =>
    p === '/auth/me'
      ? { id: 'read', username: 'reader', role: 'user' }
      : p === '/skills'
        ? { items: [] }
        : undefined,
  )
  await openPage(reader, 'tools', 3166, 800)
  await reader.waitForSelector('.sn-skills, .sn-empty')
  assert.doesNotMatch(await reader.evaluate(() => document.body.innerText), /Publish a skill/)
  await reader.close()
} finally {
  await browser.close()
  server.close()
  rmSync(dir, { recursive: true, force: true })
}
