// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { expect, it, vi } from 'vitest'
import { lessonProblem, pickLesson, reviewLessons, stillCurrent } from './teamLessons'

const source = {
  title: 'private-title', body: 'private-content', tags: ['goal-lesson', 'private-tag'],
  created_at: 'private-date', updated_at: 'private-update',
}
const excerpt = { source, text: 'Verify totals.\r\n# Check evidence.' }
const read = async () => source
const empty = async () => []
const build = () => reviewLessons('finance', 'accounting', [excerpt], [])

it('publishes just the reviewed UTF-8 text and requires a non-executable scoped file', async () => {
  const review = await build()
  expect(review.body).toMatchObject({ scope: 'accounting', name: 'lessons-finance' })
  expect(review.body.files).toHaveLength(1)
  const file = review.body.files[0]
  expect(file).toMatchObject({ path: 'SKILL.md', executable: false })
  expect(atob(file.content_base64)).toBe(review.markdown)
  expect(review.markdown).toContain('> Verify totals.\n> # Check evidence.')
  expect(review.markdown + JSON.stringify(review.body)).not.toContain('private')
  expect(source.body).toBe('private-content')
})

it('rejects stale note selections and invalid source content', () => {
  expect(pickLesson(source.title, source).text).toBe(source.body)
  for (const change of [{ tags: [] }, { title: 'different' }, { body: ' ' }, { body: '界'.repeat(667) }]) {
    expect(() => pickLesson(source.title, { ...source, ...change })).toThrow()
  }
})

it('rejects repeated notes, duplicate excerpts, oversize and empty inputs', () => {
  expect(lessonProblem([excerpt])).toBe('')
  expect(lessonProblem([])).toBeTruthy()
  expect(lessonProblem([excerpt, { ...excerpt, text: 'other' }])).toContain('once')
  expect(lessonProblem([excerpt, { ...excerpt, source: { ...source, title: 'second' } }])).toContain('duplicate')
  expect(lessonProblem([{ ...excerpt, text: '☀'.repeat(667) }])).toBeTruthy()
  expect(lessonProblem(Array(13).fill(excerpt))).toContain('12')
})

it('never falls back to a base skill or changes another skill family', async () => {
  const { record } = await build()
  for (const scope of ['', ' ', '.team', 'a/b']) {
    await expect(reviewLessons('finance', scope, [excerpt], [])).rejects.toThrow()
  }
  for (const change of [{ scope: 'other' }, { scope: null }, { description: 'different' },
    { files: [{ ...record.files[0], executable: true }] }, { files: [] }]) {
    await expect(reviewLessons('finance', 'accounting', [excerpt], [{ ...record, ...change }])).rejects.toThrow()
  }
})

it('detects no-op publication, edits and scope-specific versions', async () => {
  const { record } = await build()
  const same = await reviewLessons('finance', 'accounting', [excerpt], [record])
  expect(same.unchanged).toBe(true)
  const edit = await reviewLessons('finance', 'accounting', [{ ...excerpt, text: 'Updated.' }], [record])
  expect(edit.unchanged).toBe(false)
  expect(edit.record.digest_sha256).not.toEqual(record.digest_sha256)
  expect((await reviewLessons('finance', 'other', [excerpt], [])).record.version).not.toBe(record.version)
})

it('stops before touching the catalog if a note changed or became inaccessible', async () => {
  const review = await build()
  const catalog = vi.fn(empty)
  for (const change of [{ body: 'modified' }, { tags: [] }, { title: 'other' }, { updated_at: 'newer' }]) {
    expect(await stillCurrent([excerpt], review, async () => ({ ...source, ...change }), catalog)).toBe(false)
  }
  await expect(stillCurrent([excerpt], review, async () => { throw Error('gone') }, catalog)).rejects.toThrow()
  expect(catalog).not.toHaveBeenCalled()
})

it('checks competing creates, updates and deletions before publication', async () => {
  const first = await build()
  const catalog = async () => [first.record]
  expect(await stillCurrent([excerpt], first, read, empty)).toBe(true)
  expect(await stillCurrent([excerpt], first, read, catalog)).toBe(false)
  const next = await reviewLessons('finance', 'accounting', [{ ...excerpt, text: 'new' }], await catalog())
  expect(await stillCurrent([excerpt], next, read, catalog)).toBe(true)
  expect(await stillCurrent([excerpt], next, read, empty)).toBe(false)
  expect(await stillCurrent([excerpt], next, read, async () => [next.record])).toBe(false)
})
