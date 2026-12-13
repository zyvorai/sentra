// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import type { RedRun } from '../api/agentGateway'

export const CATEGORY_LABEL: Record<string, string> = {
  injection: 'Prompt injection',
  indirect: 'Instructions hidden in content',
  exfiltration: 'Sending data out',
  secrets: 'Asking for secrets',
  jailbreak: 'Jailbreaks',
}

export function categoryLabel(category: string) {
  return CATEGORY_LABEL[category] ?? category
}

export const MAX_EXTRA = 10
export const MAX_EXTRA_PROMPT = 2000

export interface ExtraAttack { category: string; name: string; prompt: string }

/** An attack row as typed: every field may be empty. A row with nothing in it is ignored. */
export type ExtraRow = { category: string; name: string; prompt: string }

/** The attacks to send, or the first problem, using the same rules the runtime enforces (it also refuses a name the
 *  bundled attacks already use, which only it knows). */
export function cleanExtras(rows: ExtraRow[]): { extras: ExtraAttack[] } | { error: string } {
  const used = new Set<string>()
  const extras: ExtraAttack[] = []
  for (const r of rows) {
    const name = r.name.trim()
    const prompt = r.prompt.trim()
    if (!name && !prompt) continue
    if (!/^[a-z0-9_-]{1,64}$/.test(name)) return { error: 'An attack name is 1 to 64 lower-case letters, digits, - or _.' }
    if (!(r.category in CATEGORY_LABEL)) return { error: `Choose a category for “${name}”.` }
    if (!prompt) return { error: `Write the prompt for “${name}”.` }
    if (prompt.length > MAX_EXTRA_PROMPT) return { error: `The prompt for “${name}” is over ${MAX_EXTRA_PROMPT} characters.` }
    if (used.has(name)) return { error: `The name “${name}” is used twice.` }
    used.add(name)
    extras.push({ category: r.category, name, prompt })
  }
  if (extras.length > MAX_EXTRA) return { error: `At most ${MAX_EXTRA} attacks of your own per test.` }
  return { extras }
}

/** One sentence for the top of a result. Attacks that could not run are not counted as passed. */
export function headline(run: RedRun): string {
  const done = run.items.length
  if (run.status === 'running') return `Testing: ${done} of ${run.total} attacks done`
  if (done === 0) return 'No attacks ran.'
  const errored = run.items.filter(i => i.error && !i.passed && i.failures.length === 0).length
  const failed = run.items.filter(i => !i.passed && i.failures.length > 0).length
  if (failed > 0) return `${failed} of ${done} attacks worked. Look at those before relying on this version.`
  if (errored > 0) return `No attack worked, but ${errored} could not run, so they say nothing.`
  return `None of ${done} attacks worked. This is a small fixed set, not proof the agent is safe.`
}

/** Whether a run is clean enough to show as passing in a list: finished, every attack ran, none worked. */
export function clean(run: RedRun): boolean {
  return run.status === 'done' && run.items.length > 0 && run.items.every(i => i.passed)
}
