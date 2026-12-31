// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  addRecent,
  filterEvents,
  filterVms,
  isPlainRemote,
  normalizeEndpoint,
  parseRecent,
  stateCounts,
  tokenBelongsElsewhere,
} from '../src/logic.ts'

test('endpoints are cleaned and checked', () => {
  assert.equal(normalizeEndpoint(' localhost:9095/ '), 'http://localhost:9095')
  assert.equal(normalizeEndpoint('https://a.example/base/'), 'https://a.example/base')
  for (const bad of ['', 'file:///etc/hosts', 'http://u:p@host', 'http://host/?t=1']) {
    assert.throws(() => normalizeEndpoint(bad), bad)
  }
})

test('plain http is only flagged for remote hosts', () => {
  assert.equal(isPlainRemote('http://192.0.2.10:9095'), true)
  assert.equal(isPlainRemote('http://127.0.0.1.example.com'), true)
  for (const ok of ['http://127.0.0.1:9095', 'http://localhost', 'http://[::1]:1', 'https://a.example']) {
    assert.equal(isPlainRemote(ok), false, ok)
  }
})

test('a token stays with the server it was used on', () => {
  const used = { origin: 'http://a.example', token: 't' }
  assert.equal(tokenBelongsElsewhere(used, 'http://b.example', 't'), true)
  assert.equal(tokenBelongsElsewhere(used, 'http://a.example/x', 't'), false)
  assert.equal(tokenBelongsElsewhere(used, 'http://b.example', 'new'), false)
  assert.equal(tokenBelongsElsewhere(null, 'http://b.example', 't'), false)
})

test('recent endpoints are bounded and tolerate bad storage', () => {
  assert.deepEqual(addRecent(['b', 'a'], 'a'), ['a', 'b'])
  assert.equal(addRecent(['1', '2', '3', '4', '5'], '6').length, 5)
  assert.deepEqual(parseRecent('{'), [])
  assert.deepEqual(parseRecent('{"a":1}'), [])
  assert.deepEqual(parseRecent('["a",2]'), ['a'])
})

test('VM and event filters', () => {
  const vm = (name: string, state: string) => ({ name, state, cpus: 1, memory: 1 })
  const vms = [vm('web-10', 'Running'), vm('web-2', 'Stopped')]
  assert.deepEqual(filterVms(vms, '').map((v) => v.name), ['web-2', 'web-10'])
  assert.deepEqual(filterVms(vms, 'stop').map((v) => v.name), ['web-2'])
  assert.deepEqual(stateCounts(vms), [['Running', 1], ['Stopped', 1]])
  const events = [{ id: '1', event_type: 'error', vm_name: 'db', detail: null, timestamp: '' }]
  assert.equal(filterEvents(events, 'ERR').length, 1)
  assert.equal(filterEvents(events, 'web').length, 0)
})
