// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { describe, it, expect } from 'vitest'
import { checkRemote, remoteHost } from './a2aRemotes'

describe('A2A remote checks', () => {
  it('accepts https and http to loopback', () => {
    expect(checkRemote('peer', 'https://agents.example.com/a2a', '').remote).toEqual({ name: 'peer', url: 'https://agents.example.com/a2a' })
    expect(checkRemote('local', 'http://127.0.0.1:9000/rpc', '30').remote?.timeout_seconds).toBe(30)
    expect(checkRemote('local', 'http://localhost:9000/rpc', '').errors).toEqual({})
    expect(checkRemote('local', 'http://[::1]:9000/rpc', '').errors).toEqual({})
  })
  it('refuses plain http elsewhere, credentials and other schemes', () => {
    expect(checkRemote('p', 'http://agents.example.com/a2a', '').errors.url).toBeTruthy()
    expect(checkRemote('p', 'http://10.0.0.5/a2a', '').errors.url).toBeTruthy()
    expect(checkRemote('p', 'https://u:pw@agents.example.com/', '').errors.url).toMatch(/credentials/)
    expect(checkRemote('p', 'ftp://agents.example.com/', '').errors.url).toBeTruthy()
    expect(checkRemote('p', 'not a url', '').errors.url).toBeTruthy()
  })
  it('checks the name and timeout', () => {
    expect(checkRemote('', 'https://a.example', '').errors.name).toBeTruthy()
    expect(checkRemote('Peer', 'https://a.example', '').errors.name).toBeTruthy()
    expect(checkRemote('a'.repeat(65), 'https://a.example', '').errors.name).toBeTruthy()
    expect(checkRemote('p', 'https://a.example', '0').errors.timeout).toBeTruthy()
    expect(checkRemote('p', 'https://a.example', '601').errors.timeout).toBeTruthy()
    expect(checkRemote('p', 'https://a.example', '600').errors.timeout).toBeUndefined()
    expect(checkRemote('p', 'https://a.example', '1.5').errors.timeout).toBeTruthy()
  })
  it('names the host', () => {
    expect(remoteHost('https://agents.example.com:8443/a2a')).toBe('agents.example.com:8443')
    expect(remoteHost('nope')).toBe('')
  })
})
