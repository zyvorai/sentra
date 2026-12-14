// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import type { SessionView } from '../api/agents'

export type Action = 'hibernate' | 'resume'
export const batchLimit = 10
export const required = { hibernate: 'running', resume: 'hibernated' }
const expected = { hibernate: 'hibernated', resume: 'running' }

// A review never needs session inputs, errors or request payloads.
export function project(s: SessionView) {
  const {
    id,
    agent,
    agent_version,
    sandbox_id,
    user_id,
    status,
    updated_at,
    last_event_seq,
    expires_at,
    sandbox_released,
  } = s
  return {
    id,
    agent,
    agent_version,
    sandbox_id,
    user_id,
    status,
    updated_at,
    last_event_seq,
    expires_at,
    sandbox_released,
  }
}
export type Candidate = ReturnType<typeof project>

export function blocked(row: Candidate, action: Action, now: number) {
  if (
    !row.id ||
    !row.agent ||
    !row.agent_version ||
    !row.sandbox_id ||
    !Number.isFinite(Date.parse(row.updated_at)) ||
    !Number.isSafeInteger(row.last_event_seq) ||
    row.last_event_seq < 0
  )
    return 'Incomplete session record'
  if (row.status !== required[action]) return 'Requires ' + required[action] + ' state'
  if (row.sandbox_released !== false) return 'Sandbox unavailable or release state unknown'
  if (row.expires_at != null) {
    const expiry = Date.parse(row.expires_at)
    if (!Number.isFinite(expiry)) return 'Invalid deadline'
    if (expiry <= now) return 'Deadline passed'
  }
  return ''
}

export function candidates(items: SessionView[]) {
  const seen = new Set<string>()
  return items
    .map((row) => {
      if (typeof row?.id !== 'string' || !row.id || seen.has(row.id))
        throw new Error('Invalid session list')
      seen.add(row.id)
      return project(row)
    })
    .filter((row) => ['running', 'hibernated', 'hibernating'].includes(row.status))
}

function sameIdentity(a: Candidate, b: Candidate) {
  return (
    a.id === b.id &&
    a.agent === b.agent &&
    a.agent_version === b.agent_version &&
    a.sandbox_id === b.sandbox_id &&
    a.user_id === b.user_id
  )
}

export type Result = {
  row: Candidate
  state: 'ready' | 'skipped' | 'confirmed' | 'uncertain' | 'stopped'
  reason: string
}
type Reader = (id: string) => Promise<SessionView>
type Writer = (id: string, action: Action) => Promise<unknown>

function validate(rows: Candidate[]) {
  if (!rows.length || rows.length > batchLimit || new Set(rows.map((r) => r.id)).size !== rows.length)
    throw new Error('Invalid batch selection')
}

async function check(row: Candidate, action: Action, read: Reader): Promise<Result> {
  const skip = (reason: string): Result => ({ row, state: 'skipped', reason })
  const initial = blocked(row, action, Date.now())
  if (initial) return skip(initial)
  try {
    const fresh = project(await read(row.id))
    if (!sameIdentity(row, fresh)) return skip('Session identity changed')
    const reason = blocked(fresh, action, Date.now())
    if (reason) return skip(reason)
    if (
      row.expires_at !== fresh.expires_at ||
      row.updated_at !== fresh.updated_at ||
      row.last_event_seq !== fresh.last_event_seq
    )
      return skip('Session changed since selection')
    return { row, state: 'ready', reason: 'Ready' }
  } catch {
    return skip('Could not verify session')
  }
}

export async function review(rows: Candidate[], action: Action, read: Reader, signal: AbortSignal) {
  validate(rows)
  const results: Result[] = []
  for (const row of rows) {
    if (signal.aborted) break
    results.push(await check(row, action, read))
  }
  return results
}

function confirmed(value: unknown, row: Candidate, action: Action) {
  if (!value || typeof value !== 'object') return false
  const reply = project(value as SessionView)
  return (
    sameIdentity(row, reply) && reply.status === expected[action] && reply.sandbox_released === false
  )
}

// Re-read each reviewed target immediately before writing. The runtime performs
// its own status check under the session lock. Never replay an ambiguous POST.
export async function execute(
  rows: Candidate[],
  action: Action,
  read: Reader,
  write: Writer,
  signal: AbortSignal,
  report: (r: Result) => void,
) {
  validate(rows)
  let interrupted = false
  for (const row of rows) {
    const stopped: Result = { row, state: 'stopped', reason: 'Not sent' }
    if (interrupted || signal.aborted) {
      report(stopped)
      continue
    }
    const checked = await check(row, action, read)
    if (signal.aborted) {
      report(stopped)
      continue
    }
    if (checked.state !== 'ready') {
      report(checked)
      continue
    }
    let ok = false
    try {
      ok = confirmed(await write(row.id, action), row, action)
    } catch {
      // A timeout or disconnect does not establish whether the operation ran.
    }
    if (ok) report({ row, state: 'confirmed', reason: 'Confirmed ' + expected[action] })
    else {
      interrupted = true
      report({ row, state: 'uncertain', reason: 'Unconfirmed. Check session before retrying.' })
    }
  }
}
