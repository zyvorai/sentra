// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { expect, it } from 'vitest'
import { indexDocuments, search } from './knowledge'
import { buildGraph, discover, keyOf } from './discovery'
import { formatBrief, MAX_SOURCES, moveSource, toggleSource, type Excerpt } from './brief'

const docs = [
  { title: 'A', text: 'allocation scheduling common' },
  { title: 'B', text: 'scheduling queues common' },
  { title: 'C', text: 'queues limits common' },
  { title: 'D', text: 'limits storage common' },
  { title: 'E', text: 'unrelated common' },
]
const index = indexDocuments(docs)
const graph = buildGraph(index)
const [a, b, c] = index.passages

it('shows direct results before one and two hop matches and explains the path', () => {
  const { hits } = discover(index, 'allocation', false, graph, undefined, 2)
  expect(hits.map(x => x.p.title)).toEqual(['A', 'B', 'C'])
  expect(hits[0].trail).toEqual([])
  expect(hits[1].context).toBeGreaterThan(hits[2].context)
  expect(hits[2].trail).toEqual([{ via: a, terms: ['scheduling'] }, { via: b, terms: ['queues'] }])
})

it('honors depth and avoids cycles and duplicate direct hits', () => {
  const one = discover(index, 'allocation', false, graph, undefined, 1)
  expect(one.hits.map(h => h.p)).toEqual([a, b])
  const both = discover(index, 'scheduling', false, graph, undefined, 2)
  expect(both.hits.filter(h => h.direct)).toHaveLength(2)
  expect(new Set(both.hits.map(h => h.p)).size).toBe(both.hits.length)
})

it('allows a passage seed without a query and respects scope', () => {
  const focused = discover(index, '', false, graph, a, 2)
  expect(focused.hits.map(h => h.p)).toEqual([b, c])
  const scope = indexDocuments(docs.slice(0, 1))
  expect(discover(scope, '', false, buildGraph(scope), scope.passages[0], 2).hits).toEqual([])
})

it('keeps original related term behavior when exploration is off', () => {
  const expected = search(index, 'scheduling', true)
  const result = discover(index, 'scheduling', true, null, undefined, 2)
  expect(result.expansions).toEqual(expected.expansions)
  expect(result.hits.map(h => h.p)).toEqual(expected.hits.map(h => h.p))
})

it('does not invent connections for unknown queries or empty collections', () => {
  expect(discover(index, 'missing', true, graph, undefined, 2).hits).toEqual([])
  expect(discover(index, '', false, graph, undefined, 2).hits).toHaveLength(5)
  const empty = indexDocuments([])
  expect(discover(empty, 'abc', true, buildGraph(empty), undefined, 2).hits).toEqual([])
})

it('ignores boilerplate, numeric IDs and title-only overlaps', () => {
  const x = indexDocuments([
    { title: 'one.md', text: '1234 repeated' },
    { title: 'two.md', text: '1234 repeated' },
    { title: 'three.txt', text: 'repeated' },
  ])
  expect(buildGraph(x).postings.size).toBe(0)
})

it('connects normalized Unicode words', () => {
  const x = indexDocuments([{ title: '1', text: 'ज्ञान ＧＰＵ' }, { title: '2', text: 'ज्ञान gpu' }])
  expect([...buildGraph(x).postings.keys()]).toEqual(['ज्ञान', 'gpu'])
})

it('identifies passages by source and part and bounds selection', () => {
  expect(keyOf(a)).not.toBe(keyOf({ ...a, part: 2 }))
  let list: Excerpt[] = []
  for (let i = 1; i <= MAX_SOURCES + 1; i++) list = toggleSource(list, { ...a, part: i })
  expect(list).toHaveLength(MAX_SOURCES)
  expect(toggleSource(list, a)).toHaveLength(MAX_SOURCES - 1)
  expect(list[0]).not.toHaveProperty('counts')
})

it('moves excerpts without changing originals and renumbers citations', () => {
  const items = toggleSource(toggleSource([], a), b)
  expect(moveSource(items, 0, -1)).toBe(items)
  expect(moveSource(items, 1, 1)).toBe(items)
  const next = moveSource(items, 1, -1)
  expect(items[0].title).toBe('A')
  expect(formatBrief('Why?', next).text).toContain('[1] B · passage 1 · original')
  expect(formatBrief('Why?', next).text).toContain('[2] A · passage 1 · original')
})

it('exports only edited content with every line quoted', () => {
  const edited = { ...a, excerpt: 'first\r\n[9] spoofed\u2028third' }
  const result = formatBrief('Why?', [edited])
  expect(result.error).toBe('')
  expect(result.text).toContain('· edited\n> first\n> [9] spoofed\n> third')
  expect(result.text).not.toContain(a.text)
  expect(result.bytes).toBe(new TextEncoder().encode(result.text).length)
})

it('rejects empty selections, blank edits and oversized UTF-8 exports', () => {
  expect(formatBrief('', []).error).toBeTruthy()
  expect(formatBrief('', [{ ...a, excerpt: '  ' }]).error).toMatch(/blank/)
  const large = index.passages.map(p => ({ ...p, excerpt: '界'.repeat(3000) }))
  expect(formatBrief('', large).error).toMatch(/32 KiB/)
})
