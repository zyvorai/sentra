// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { describe, it, expect } from 'vitest'
import { allTags, connections, filterNotes, missingNotes, noteProblem, parseTags, sameTitle } from './notes'
import type { KnowledgeGraph, KnowledgeSummary } from '../api/agentGateway'

const g: KnowledgeGraph = {
  nodes: [{ title: 'Alpha', exists: true }, { title: 'Beta', exists: true }, { title: 'Ghost', exists: false }],
  edges: [{ from: 'Beta', to: 'Ghost' }, { from: 'Alpha', to: 'Beta' }, { from: 'Alpha', to: 'ghost' }],
  truncated: false,
}
const item = (title: string, tags: string[], updated_at: string): KnowledgeSummary => ({ title, tags, updated_at, links_out: 0, links_in: 0 })

describe('parseTags', () => {
  it('splits on commas and spaces, drops # and case and repeats', () => {
    expect(parseTags('#Ops, finance  ops\n,')).toEqual(['ops', 'finance'])
    expect(parseTags('')).toEqual([])
  })
})

describe('noteProblem', () => {
  it('accepts a normal note and refuses what the server would', () => {
    expect(noteProblem('Fiscal year', ['a'])).toBeNull()
    expect(noteProblem('  ', [])).toContain('title')
    expect(noteProblem('x'.repeat(121), [])).toContain('120')
    expect(noteProblem('a [[b]]', [])).toContain('brackets')
    expect(noteProblem('a\nb', [])).toContain('brackets')
    expect(noteProblem('ok', Array.from({ length: 17 }, (_, i) => 't' + i))).toContain('16')
  })
})

describe('connections and missing notes', () => {
  it('lists links sorted, marking those to notes that do not exist', () => {
    const c = connections(g)
    expect(c.map(x => x.from + '>' + x.to)).toEqual(['Alpha>Beta', 'Alpha>ghost', 'Beta>Ghost'])
    expect(c.map(x => x.exists)).toEqual([true, false, false])
  })
  it('counts how many notes want each missing title, case-insensitively', () => {
    expect(missingNotes(g)).toEqual([{ title: 'ghost', links: 2 }])
  })
})

describe('filterNotes', () => {
  const items = [item('Beta', ['ops'], '2026-01-02'), item('Alpha', ['ops', 'fin'], '2026-01-03'), item('Gamma', [], '2026-01-01')]
  it('filters by tag and title text and puts the newest first', () => {
    expect(filterNotes(items, '', '').map(n => n.title)).toEqual(['Alpha', 'Beta', 'Gamma'])
    expect(filterNotes(items, 'ops', '').map(n => n.title)).toEqual(['Alpha', 'Beta'])
    expect(filterNotes(items, 'ops', 'BET').map(n => n.title)).toEqual(['Beta'])
    expect(allTags(items)).toEqual(['fin', 'ops'])
  })
  it('matches titles ignoring case', () => {
    expect(sameTitle(' Alpha ', 'alpha')).toBe(true)
    expect(sameTitle('a', 'b')).toBe(false)
  })
})
