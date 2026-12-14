// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { expect, it, vi } from 'vitest'
import type { SignedRecording } from './recording'
import {
  checkRecordings,
  inventory,
  limit,
  needsReview,
  parseKey,
  retryable,
  totals,
  type Result,
  type Run,
} from './recordingReview'

const signer = 'a'.repeat(64)
const other = 'b'.repeat(64)
const at = '2026-01-01T00:00:00Z'
function run(id: string): Run {
  return { id, agent: 'private-agent', agent_version: 'v1', created_at: at, status: 'completed' }
}
function record(id: string): SignedRecording {
  return {
    digest: 'd'.repeat(64),
    signer,
    signature: 'c'.repeat(128),
    bundle: {
      format: 'merion-recording/1',
      session: run(id),
      masking: 'masked',
      steps: [
        { n: 0, source: 'journal', at, detail: { host: 'private-detail' } },
        { n: 1, source: 'event', at },
        { n: 2, source: 'approval', at },
      ],
    },
  }
}
const verify = async () => ({ valid: true, signer })
async function inspect(
  value: SignedRecording,
  verifier: Parameters<typeof checkRecordings>[2] = verify,
) {
  const results: Result[] = []
  await checkRecordings(
    [run('private-id')],
    async () => value,
    verifier,
    new AbortController().signal,
    (r) => results.push(r),
  )
  return results[0]
}
it('normalizes complete public keys and leaves comparison optional', () => {
  expect(parseKey(' ' + signer.toUpperCase())).toBe(signer)
  expect(parseKey(' ')).toBe('')
  expect(parseKey('g'.repeat(64))).toBeNull()
  expect(parseKey(signer.slice(1))).toBeNull()
})
it('retains only the identity fields needed for selection', () => {
  const s = {
    ...run('private-id'),
    input: 'private-input',
    sandbox_id: 'private-sandbox',
    updated_at: at,
    last_event_seq: 0,
  }
  expect(inventory([s])).toEqual([run('private-id')])
  expect(() => inventory([s, s])).toThrow()
})
it('requires matching ID, agent and release before sending for verification', async () => {
  const check = vi.fn(verify)
  for (const change of [
    { id: 'wrong' },
    { agent: 'wrong' },
    { agent_version: 'wrong' },
    { agent_version: undefined },
  ]) {
    const signed = record('private-id')
    Object.assign(signed.bundle.session, change)
    expect((await inspect(signed, check)).state).toBe('mismatch')
  }
  expect(check).not.toHaveBeenCalled()
})
it('rejects unknown formats, invalid envelopes and unrecognized step types', async () => {
  const signed = record('private-id')
  expect((await inspect({ ...signed, signature: 'x' })).state).toBe('malformed')
  expect((await inspect({ ...signed, bundle: { ...signed.bundle, format: 'other' } })).state).toBe(
    'malformed',
  )
  Object.assign(signed.bundle.steps[0], { source: 'other' })
  expect((await inspect(signed)).state).toBe('malformed')
})
it('distinguishes verifier rejection from missing or inconsistent verdicts', async () => {
  const signed = record('private-id')
  const denied = await inspect(signed, async () => ({ valid: false }))
  expect(denied.state).toBe('invalid')
  expect(retryable(denied)).toBe(false)
  for (const verdict of [{ valid: true }, { valid: true, signer: other }]) {
    expect((await inspect(signed, async () => verdict)).state).toBe('unchecked')
  }
  const outage = await inspect(signed, async () => {
    throw new Error('unavailable')
  })
  expect(retryable(outage)).toBe(true)
  expect(outage.state).toBe('unchecked')
})
it('separates expected signer comparison from signature validity', async () => {
  const result = await inspect(record('private-id'))
  expect(result.state).toBe('valid')
  expect(needsReview(result, signer)).toBe(false)
  expect(needsReview(result, other)).toBe(true)
  expect(totals([result], '').unexpected).toBeNull()
  expect(totals([result], other)).toMatchObject({ unexpected: 1, attention: 1, counts: { valid: 1 } })
})
it('counts equal timestamps as ordered and flags gaps, reversals and empty bundles', async () => {
  const signed = record('private-id')
  const ok = await inspect(signed)
  signed.bundle.steps[1].n = 4
  signed.bundle.steps[2].at = '2025-01-01T00:00:00Z'
  const issue = await inspect(signed)
  signed.bundle.steps = []
  const empty = await inspect(signed)
  expect(totals([ok, issue, empty], signer)).toMatchObject({
    attention: 2,
    sequenceIssues: 1,
    timeIssues: 1,
    empty: 1,
    sources: { journal: 2, event: 2, approval: 2 },
  })
})
it('never retains step details or exports identifiers, keys or digests in aggregate reports', async () => {
  const result = await inspect(record('private-id'))
  expect(JSON.stringify(result)).not.toContain('private-detail')
  expect(JSON.stringify(totals([result], signer))).not.toMatch(/private|a{64}|d{64}|c{128}/)
})
it('rejects duplicate, empty and oversized batches before exporting', async () => {
  const read = vi.fn(async (id: string) => record(id))
  for (const runs of [
    [],
    [run('x'), run('x')],
    Array.from({ length: limit + 1 }, (_, i) => run(String(i))),
  ]) {
    await expect(
      checkRecordings(runs, read, verify, new AbortController().signal, vi.fn()),
    ).rejects.toThrow()
  }
  expect(read).not.toHaveBeenCalled()
})
it('continues after an unavailable recording and processes exports sequentially', async () => {
  const log: string[] = []
  const results: Result[] = []
  await checkRecordings(
    ['a', 'b', 'c'].map(run),
    async (id) => {
      log.push('read ' + id)
      if (id === 'a') throw new Error()
      return record(id)
    },
    async (s) => {
      log.push('verify ' + s.bundle.session.id)
      return verify()
    },
    new AbortController().signal,
    (r) => results.push(r),
  )
  expect(log).toEqual(['read a', 'read b', 'verify b', 'read c', 'verify c'])
  expect(results.filter(retryable).map((r) => r.run.id)).toEqual(['a'])
})
it('stops between export and verification without sending subsequent requests', async () => {
  const controller = new AbortController()
  const read = vi.fn(async (id: string) => {
    controller.abort()
    return record(id)
  })
  const verifier = vi.fn(verify)
  const results: Result[] = []
  await checkRecordings([run('a'), run('b')], read, verifier, controller.signal, (r) => results.push(r))
  expect(read).toHaveBeenCalledTimes(1)
  expect(verifier).not.toHaveBeenCalled()
  expect(results.map((r) => r.state)).toEqual(['stopped', 'stopped'])
})
