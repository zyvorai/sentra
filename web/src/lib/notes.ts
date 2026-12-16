// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import type { KnowledgeGraph, KnowledgeSummary } from '../api/agentGateway'

export const MAX_TAGS = 16
export const MAX_TITLE = 120

/** Tags from a comma or space separated field: lower case, no duplicates, no empty ones. */
export function parseTags(text: string): string[] {
  const out: string[] = []
  for (const raw of text.split(/[\s,]+/)) {
    const t = raw.trim().replace(/^#/, '').toLowerCase()
    if (t && !out.includes(t)) out.push(t)
  }
  return out
}

/** The first thing wrong with a note, or null. The server checks again. */
export function noteProblem(title: string, tags: string[]): string | null {
  const t = title.trim()
  if (!t) return 'Give the note a title.'
  if (t.length > MAX_TITLE) return `A title is at most ${MAX_TITLE} characters.`
  if (/[[\]\n]/.test(t)) return 'A title cannot contain square brackets or line breaks, because [[Title]] is how notes link.'
  if (tags.length > MAX_TAGS) return `A note has at most ${MAX_TAGS} tags.`
  return null
}

/** Case-insensitive title match, as links resolve. */
export const sameTitle = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase()

export interface Connection { from: string; to: string; exists: boolean }

/** Every link in the graph as a readable row, links to notes that do not exist yet marked, sorted by source. */
export function connections(g: KnowledgeGraph): Connection[] {
  const exists = new Map(g.nodes.map(n => [n.title.toLowerCase(), n.exists]))
  return g.edges
    .map(e => ({ from: e.from, to: e.to, exists: exists.get(e.to.toLowerCase()) ?? true }))
    .sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to))
}

/** Titles that are linked to but have no note, each with how many notes link to it, most wanted first. */
export function missingNotes(g: KnowledgeGraph): { title: string; links: number }[] {
  const counts = new Map<string, { title: string; links: number }>()
  for (const c of connections(g)) {
    if (c.exists) continue
    const k = c.to.toLowerCase()
    counts.set(k, { title: counts.get(k)?.title ?? c.to, links: (counts.get(k)?.links ?? 0) + 1 })
  }
  return [...counts.values()].sort((a, b) => b.links - a.links || a.title.localeCompare(b.title))
}

/** Notes filtered by a tag and a title fragment, newest first. */
export function filterNotes(items: KnowledgeSummary[], tag: string, query: string): KnowledgeSummary[] {
  const q = query.trim().toLowerCase()
  return items
    .filter(n => (!tag || n.tags.includes(tag)) && (!q || n.title.toLowerCase().includes(q)))
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
}

export const allTags = (items: KnowledgeSummary[]) => [...new Set(items.flatMap(n => n.tags))].sort()
