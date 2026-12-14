// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import type { SessionView } from '../api/agents'
import type { SignedRecording, RecordingStep } from './recording'

export const limit = 12
export const labels = {
  valid: 'Valid signature',
  invalid: 'Invalid signature or digest',
  mismatch: 'Run identity mismatch',
  malformed: 'Unsupported recording',
  unavailable: 'Recording unavailable',
  unchecked: 'Verification unavailable',
  stopped: 'Stopped',
}
export type State = keyof typeof labels
export type Run = Pick<SessionView, 'id' | 'agent' | 'agent_version' | 'status' | 'created_at'>
type Verify = (record: SignedRecording) => Promise<{ valid: boolean; signer?: string }>
type Read = (id: string) => Promise<SignedRecording>
const keyPattern = /^[a-f0-9]{64}$/i
export function parseKey(value: string) {
  const key = value.trim().toLowerCase()
  return !key || keyPattern.test(key) ? key : null
}

export function inventory(rows: SessionView[]): Run[] {
  const ids = new Set<string>()
  return rows
    .map(({ id, agent, agent_version, status, created_at }) => {
      if (!id || ids.has(id) || !agent || !agent_version)
        throw new Error('Missing or duplicate run identity')
      ids.add(id)
      return { id, agent, agent_version, status, created_at }
    })
    .sort(
      (a, b) =>
        (Date.parse(b.created_at) || 0) - (Date.parse(a.created_at) || 0) || a.id.localeCompare(b.id),
    )
}

function coverage(steps: RecordingStep[]) {
  const counts = { journal: 0, event: 0, approval: 0 }
  let sequenceErrors = 0
  let timeErrors = 0
  let previous = -Infinity
  for (const [index, step] of steps.entries()) {
    if (!step || !['journal', 'event', 'approval'].includes(step.source)) return null
    counts[step.source]++
    if (step.n !== index) sequenceErrors++
    const at = typeof step.at === 'string' ? Date.parse(step.at) : NaN
    if (!Number.isFinite(at) || at < previous) timeErrors++
    if (Number.isFinite(at)) previous = at
  }
  return { ...counts, total: steps.length, sequenceErrors, timeErrors }
}

export type Result = { run: Run; at: number } & (
  | { state: Exclude<State, 'valid'> }
  | { state: 'valid'; signer: string; digest: string; steps: NonNullable<ReturnType<typeof coverage>> }
)
async function inspect(run: Run, read: Read, verify: Verify, signal: AbortSignal): Promise<Result> {
  const failed = (state: Exclude<State, 'valid'>): Result => ({ run, state, at: Date.now() })
  let signed: SignedRecording
  try {
    signed = await read(run.id)
  } catch {
    return failed('unavailable')
  }
  if (signal.aborted) return failed('stopped')
  const bundle = signed?.bundle
  if (
    bundle?.format !== 'merion-recording/1' ||
    !bundle.session ||
    !Array.isArray(bundle.steps) ||
    typeof signed.signer !== 'string' ||
    !keyPattern.test(signed.signer) ||
    typeof signed.digest !== 'string' ||
    !keyPattern.test(signed.digest) ||
    typeof signed.signature !== 'string' ||
    !/^[a-f0-9]{128}$/i.test(signed.signature)
  )
    return failed('malformed')
  const { session } = bundle
  if (
    session.id !== run.id ||
    session.agent !== run.agent ||
    session.agent_version !== run.agent_version
  )
    return failed('mismatch')
  const steps = coverage(bundle.steps)
  if (!steps) return failed('malformed')
  let verdict
  try {
    verdict = await verify(signed)
  } catch {
    return failed('unchecked')
  }
  if (verdict?.valid === false) return failed('invalid')
  if (
    verdict?.valid !== true ||
    typeof verdict.signer !== 'string' ||
    verdict.signer.toLowerCase() !== signed.signer.toLowerCase()
  )
    return failed('unchecked')
  return {
    run,
    state: 'valid',
    at: Date.now(),
    signer: signed.signer.toLowerCase(),
    digest: signed.digest,
    steps,
  }
}

// Fetching a recording creates a runtime audit event. Keep the queue explicit,
// process a single bundle at a time and never retry exports automatically.
export async function checkRecordings(
  runs: Run[],
  read: Read,
  verify: Verify,
  signal: AbortSignal,
  report: (row: Result) => void,
) {
  if (!runs.length || runs.length > limit || new Set(runs.map((r) => r.id)).size !== runs.length)
    throw new Error('Invalid recording selection')
  for (const run of runs) {
    if (signal.aborted) {
      report({ run, state: 'stopped', at: Date.now() })
      continue
    }
    report(await inspect(run, read, verify, signal))
  }
}
export function retryable(row: Result) {
  return row.state === 'stopped' || row.state === 'unchecked' || row.state === 'unavailable'
}
export function needsReview(row: Result, key: string) {
  return (
    row.state !== 'valid' ||
    !!(key && key !== row.signer) ||
    !row.steps.total ||
    !!row.steps.sequenceErrors ||
    !!row.steps.timeErrors
  )
}

export function totals(rows: Result[], key: string) {
  const counts = {
    valid: 0,
    invalid: 0,
    mismatch: 0,
    malformed: 0,
    unavailable: 0,
    unchecked: 0,
    stopped: 0,
  }
  const sources = { journal: 0, event: 0, approval: 0 }
  const signers = new Set<string>()
  let unexpected = 0,
    empty = 0,
    sequenceIssues = 0,
    timeIssues = 0,
    attention = 0
  for (const row of rows) {
    counts[row.state]++
    if (needsReview(row, key)) attention++
    if (row.state !== 'valid') continue
    signers.add(row.signer)
    if (key && row.signer !== key) unexpected++
    if (!row.steps.total) empty++
    if (row.steps.sequenceErrors) sequenceIssues++
    if (row.steps.timeErrors) timeIssues++
    sources.journal += row.steps.journal
    sources.event += row.steps.event
    sources.approval += row.steps.approval
  }
  return {
    selected: rows.length,
    counts,
    attention,
    distinctSigners: signers.size,
    expectedKeyProvided: !!key,
    unexpected: key ? unexpected : null,
    empty,
    sequenceIssues,
    timeIssues,
    sources,
  }
}
