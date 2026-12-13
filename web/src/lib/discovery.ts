// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import type { Index } from './knowledge'
import { search, vector as countWords } from './knowledge'

export type Passage = Index['passages'][number]
export type Citation = Pick<Passage, 'title' | 'part' | 'text'>
export const keyOf = (p: Citation) => JSON.stringify([p.title, p.part])
type Link = { via: Passage; terms: string[] }
export type Match = { p: Passage; direct: number; context: number; trail: Link[] }

type Row = { p: Passage; vector: Map<string, number> }
type Posting = { row: Row; weight: number }

// Keep only terms that can connect two passages. Cap document frequency
// to avoid quadratic work on boilerplate, even for large log collections.
export function buildGraph(index: Index) {
  const postings = new Map<string, Posting[]>()
  const rows = new Map<Passage, Row>()
  const n = index.passages.length
  const ceiling = Math.min(64, Math.max(2, Math.floor(n * .6)))
  for (const p of index.passages) {
    const vector = new Map<string, number>()
    const row = { p, vector }
    rows.set(p, row)
    let norm = 0
    for (const [word, count] of countWords(p.text)) {
      const df = index.frequency.get(word)!
      // File names often repeat for dozens of chunks from the same source.
      if (df < 2 || df > ceiling || word.length < 2 || /^\d+$/.test(word)) continue
      const weight = (1 + Math.log(count)) * Math.log(1 + n / df)
      vector.set(word, weight)
      norm += weight * weight
    }
    for (const [word, weight] of vector) {
      const normalized = weight / Math.sqrt(norm)
      vector.set(word, normalized)
      const list = postings.get(word) ?? []
      list.push({ row, weight: normalized })
      postings.set(word, list)
    }
  }
  return { rows, postings }
}

export type Graph = ReturnType<typeof buildGraph>

function neighbors(graph: Graph, from: Passage, exclude: Set<Passage>) {
  const scores = new Map<Passage, number>()
  const source = graph.rows.get(from)
  if (!source) return []
  for (const [word, weight] of source.vector) {
    for (const { row, weight: other } of graph.postings.get(word)!) {
      if (exclude.has(row.p)) continue
      scores.set(row.p, (scores.get(row.p) ?? 0) + weight * other)
    }
  }
  return [...scores].filter(([, score]) => score >= .12)
    .sort((a, b) => b[1] - a[1]).slice(0, 10)
    .map(([p, score]) => {
      const other = graph.rows.get(p)!.vector
      const terms = [...source.vector].flatMap(([word, weight]) => {
        const value = other.get(word)
        return value ? [{ word, value: weight * value }] : []
      }).sort((a, b) => b.value - a.value).slice(0, 3).map(t => t.word)
      return { p, score, terms }
    })
}

// Follow the strongest path rather than accumulating votes from repeated
// copies. The second hop is discounted and can never outrank its parent.
export function explore(graph: Graph, direct: Match[], depth: 1 | 2) {
  const excluded = new Set(direct.map(hit => hit.p))
  const found = new Map<Passage, Match>()
  const best = direct[0]?.direct
  if (!best) return []
  let frontier = direct.slice(0, 5).map(hit => ({ ...hit, context: hit.direct / best }))
  for (let step = 0; step < depth; step++) {
    const next = new Map<Passage, Match>()
    for (const parent of frontier) {
      for (const { p, terms, score } of neighbors(graph, parent.p, excluded)) {
        const context = parent.context * score * (step ? .5 : 1)
        if (context < .035 || context <= (found.get(p)?.context ?? 0)) continue
        const trail = [...parent.trail, { via: parent.p, terms }]
        if (trail.some(link => link.via === p)) continue
        const hit = { p, direct: 0, context, trail }
        found.set(p, hit)
        next.set(p, hit)
      }
    }
    frontier = [...next.values()].sort((a, b) => b.context - a.context).slice(0, 8)
  }
  return [...found.values()].sort((a, b) => b.context - a.context).slice(0, 30)
}

export function discover(index: Index, query: string, related: boolean, graph: Graph | null,
  focus: Passage | undefined, depth: 1 | 2) {
  if (focus && graph) {
    const seed = { p: focus, direct: 1, context: 0, trail: [] }
    return { hits: explore(graph, [seed], depth), expansions: [] }
  }
  const result = search(index, query, related && !graph)
  const hits: Match[] = result.hits.map(hit => ({ ...hit, trail: [] }))
  if (graph && query.trim()) hits.push(...explore(graph, hits, depth))
  return { hits, expansions: result.expansions }
}
