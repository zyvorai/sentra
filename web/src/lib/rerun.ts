// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

/** Longest input text the run-again box accepts. */
export const RERUN_MAX = 20000

/** The input of a past run as editable text. A run with no input starts from an empty object. */
export function inputText(input: unknown): string {
  return JSON.stringify(input ?? {}, null, 2)
}

/** Parse what a person typed, with a message that says what is wrong. */
export function parseRerunInput(text: string): { value: unknown } | { error: string } {
  if (text.length > RERUN_MAX) return { error: `The input is longer than ${RERUN_MAX.toLocaleString()} characters.` }
  try {
    return { value: JSON.parse(text) }
  } catch {
    return { error: 'This is not valid JSON.' }
  }
}

/** Whether the typed input is the original run's input (so the new run repeats it) or an edit of it. */
export function isEdited(original: unknown, text: string): boolean {
  const parsed = parseRerunInput(text)
  if ('error' in parsed) return true
  return JSON.stringify(parsed.value) !== JSON.stringify(original ?? {})
}

/** A line about what the new run will run, which is the agent's live version, not necessarily the old run's. */
export function versionNote(runVersion: string, liveVersion: string | null): string {
  if (!liveVersion) return ''
  return liveVersion === runVersion
    ? 'The agent has not changed since this run.'
    : 'The agent has been updated since this run, so the new run uses the newer version.'
}

/** Where the run that a "Run again" started from lives. */
export function rerunLink(id: string) {
  return '/app/runs/' + encodeURIComponent(id)
}

/** The first group of a run id, enough to tell runs apart in a sentence. */
export function shortId(id: string) {
  return id.slice(0, 8)
}
