// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { describe, expect, it } from 'vitest'
import { inputText, isEdited, parseRerunInput, RERUN_MAX, rerunLink, shortId, versionNote } from './rerun'

describe('rerun', () => {
  it('shows a past input as editable JSON and an empty one as an object', () => {
    expect(inputText({ task: 'a' })).toBe('{\n  "task": "a"\n}')
    expect(inputText(null)).toBe('{}')
    expect(inputText(undefined)).toBe('{}')
  })

  it('parses valid JSON and says what is wrong with the rest', () => {
    expect(parseRerunInput('{"task":"b"}')).toEqual({ value: { task: 'b' } })
    expect(parseRerunInput('"just text"')).toEqual({ value: 'just text' })
    expect(parseRerunInput('{task')).toEqual({ error: 'This is not valid JSON.' })
    expect(parseRerunInput('x'.repeat(RERUN_MAX + 1))).toHaveProperty('error')
  })

  it('tells an edit from the original, ignoring spacing', () => {
    const original = { task: 'a', n: 1 }
    expect(isEdited(original, inputText(original))).toBe(false)
    expect(isEdited(original, '{"task":"a","n":1}')).toBe(false)
    expect(isEdited(original, '{"task":"b","n":1}')).toBe(true)
    expect(isEdited(original, '{broken')).toBe(true)
    expect(isEdited(undefined, '{}')).toBe(false)
  })

  it('says whether the agent changed', () => {
    expect(versionNote('v1', 'v1')).toMatch(/not changed/)
    expect(versionNote('v1', 'v2')).toMatch(/updated/)
    expect(versionNote('v1', null)).toBe('')
  })

  it('links to the source run and shortens its id', () => {
    expect(rerunLink('3c9a7e12-0000-4000-8000-000000000001')).toBe('/app/runs/3c9a7e12-0000-4000-8000-000000000001')
    expect(rerunLink('a/b')).toBe('/app/runs/a%2Fb')
    expect(shortId('3c9a7e12-0000-4000-8000-000000000001')).toBe('3c9a7e12')
  })
})
