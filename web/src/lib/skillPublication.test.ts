// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { describe, it, expect } from 'vitest'
import { fileLimit, issues, prepare, requestBytes, verified, type Draft, readSignature } from './skillPublication'
const doc = { path: 'SKILL.md', executable: false, source: new Blob(['# Café']) }
const helper = { path: 'bin/helper', executable: true, source: new Blob([Uint8Array.of(0, 255, 128)]) }
const draft: Draft = { name: 'notes', description: 'Example', scope: 'team', files: [helper, doc] }
describe('publication payload', () => {
  it('matches an independently calculated SHA-256 fixture including binary data, modes and big-endian lengths', async () => {
    const { record, body } = await prepare(draft)
    expect(record.digest_sha256).toBe('fd3cdee9aecab2d5d3592c44faf033245de8a3cbe5b2bde0ceb312063855429e')
    expect(record.version).toBe('fd3cdee9aeca')
    expect(body.files.map((f) => f.path)).toEqual(['SKILL.md', 'bin/helper'])
    expect(body.files[1].content_base64).toBe('AP+A')
    expect(record.files[0].size).toBe(7)
  })
  it('matches wire size with Unicode and escaped metadata', async () => {
    const d = { ...draft, description: 'नमस्ते "hello" 🎉' }
    expect(requestBytes(d)).toBe(
      new TextEncoder().encode(JSON.stringify((await prepare(d)).body)).length,
    )
  })
  it('ignores ordering and description changes', async () => {
    const first = await prepare(draft)
    const second = await prepare({ ...draft, files: [doc, helper], description: 'new' })
    expect(verified(first.record, second.record)).toBe(true)
    expect(draft.files[0]).toBe(helper)
  })
  it('detects scope, name, permission and content changes', async () => {
    const { record } = await prepare(draft)
    for (const change of [
      { scope: '' },
      { name: 'other' },
      { files: [doc, { ...helper, executable: false }] },
      { files: [helper, { ...doc, source: new Blob(['# Test!']) }] },
    ]) {
      const next = await prepare({ ...draft, ...change })
      expect(verified(record, next.record)).toBe(false)
    }
  })
  it('omits empty optional metadata', async () => {
    const { body } = await prepare({ ...draft, description: ' ', scope: ' ' })
    expect(body).not.toHaveProperty('description')
    expect(body).not.toHaveProperty('scope')
  })
  it('checks the full receipt digest', async () => {
    const { record } = await prepare(draft)
    expect(verified(record, { ...record, digest_sha256: record.version })).toBe(false)
  })
})
describe('publication limits', () => {
  it.each(['', '/absolute', '../doc', 'a/b/..', 'a//b', 'a/./b', 'a b', 'a\\b', 'x'.repeat(129)])(
    'rejects bad paths %j',
    (path) => {
      expect(issues({ ...draft, files: [doc, { ...helper, path }] })).not.toEqual([])
    },
  )
  it('requires a root document and unique paths', () => {
    expect(issues({ ...draft, files: [helper] })).toHaveLength(1)
    expect(issues({ ...draft, files: [doc, doc] })).toHaveLength(1)
    expect(issues({ ...draft, files: [doc, { ...helper, path: 'SKILL.md/child' }] })).toHaveLength(1)
  })
  it('counts Unicode scalars in descriptions', () => {
    expect(issues({ ...draft, description: '🎉'.repeat(500) })).toEqual([])
    expect(issues({ ...draft, description: '🎉'.repeat(501) })).toHaveLength(1)
  })
  it('rejects invalid names and scopes', () => {
    expect(issues({ ...draft, name: '.notes', scope: 'x'.repeat(41) })).toHaveLength(2)
    expect(issues({ ...draft, name: 'a'.repeat(80), scope: 'x'.repeat(40) })).toEqual([])
  })
  it('enforces the file count', () => {
    const files = [doc, ...Array.from({ length: 31 }, (_, i) => ({ ...helper, path: 'file' + i }))]
    expect(issues({ ...draft, files })).toEqual([])
    expect(issues({ ...draft, files: [...files, helper] })).toHaveLength(1)
  })
  it('checks the raw and encoded limits before reading files', async () => {
    const large = { ...helper, source: new Blob([new Uint8Array(fileLimit)]) }
    expect(issues({ ...draft, files: [doc, large] })).toEqual([])
    expect(
      issues({ ...draft, files: [doc, { ...large, source: new Blob([large.source, 'x']) }] }),
    ).toHaveLength(1)
    const files = [doc, ...['a', 'b', 'c'].map((path) => ({ ...large, path }))]
    await expect(prepare({ ...draft, files })).rejects.toThrow(/gateway/)
  })
})

describe('readSignature', () => {
  it('takes a SKILL.sig, nothing, or refuses', () => {
    expect(readSignature('  ')).toBeUndefined()
    expect(readSignature('{"public_key":"a","signature":"b","extra":1}\n')).toEqual({ public_key: 'a', signature: 'b' })
    for (const bad of ['x', '{}', 'null', '{"public_key":1,"signature":"b"}']) expect(readSignature(bad)).toBeNull()
  })
})
