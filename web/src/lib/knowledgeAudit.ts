// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import type { DocumentText } from './knowledge'

type Fact = { source: number; line: number; value: string }
const normal = (s: string) => s.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase()

// An explicit line format keeps this check explainable and local. Never
// infer that the most recent source is authoritative.
export function auditFacts(docs: DocumentText[], today: string) {
  const claims = new Map<string, Fact[]>()
  const dates: { source: number; line: number; value: string; status: string }[] = []
  const owners = new Map<string, Set<number>>()
  const duplicates: number[][] = []
  const groups = new Map<string, number[]>()
  let count = 0
  let skipped = 0
  docs.forEach(({text}, source) => {
    const identical = groups.get(text) ?? []
    identical.push(source)
    groups.set(text, identical)
    text.split(/\r?\n/).forEach((raw, i) => {
      const line = raw.trim()
      if (!/^(fact |review-by:|owner:)/i.test(line)) return
      if (line.length > 512 || count >= 4096) { skipped++; return }
      count++
      const match = /^(fact [^:]{1,100}|review-by|owner):\s*(.+)$/i.exec(line)
      if (!match || !match[2].trim()) { skipped++; return }
      const key = normal(match[1])
      const value = match[2].trim()
      const fact = {source, line: i + 1, value}
      if (key === 'review-by') {
        const date = new Date(value + 'T00:00:00Z')
        const valid = /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(date.getTime()) &&
          date.toISOString().slice(0,10) === value
        dates.push({...fact, status: !valid ? 'Invalid' : value <= today ? 'Due' : 'Upcoming'})
      } else if (key === 'owner') {
        const docs = owners.get(value) ?? new Set<number>()
        docs.add(source)
        owners.set(value, docs)
      } else {
        const name = key.slice(5)
        if (!name) { skipped++; return }
        const bucket = claims.get(name) ?? []
        bucket.push(fact)
        claims.set(name, bucket)
      }
    })
  })
  for (const group of groups.values()) if (group.length > 1) duplicates.push(group)
  const conflicts = [...claims].filter(([, facts]) => new Set(facts.map(f => f.value)).size > 1)
  const undated = docs.map((_,i) => i).filter(i => !dates.some(d => d.source === i))
  return { conflicts, dates, owners, duplicates, skipped, undated, keys: claims.size }
}
