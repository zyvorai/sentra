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
