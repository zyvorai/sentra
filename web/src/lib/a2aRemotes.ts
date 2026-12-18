// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
// A2A remote registry entries (agent-runtime/src/a2a_client.rs). The runtime validates again and its text is shown on refusal.

export interface A2aRemote {
  name: string
  url: string
  timeout_seconds?: number | null
}

export const MAX_TIMEOUT = 600
const NAME = /^[a-z0-9-]{1,64}$/

function loopback(host: string): boolean {
  const h = host.toLowerCase()
  return h === 'localhost' || h === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(h)
}

export interface RemoteErrors {
  name?: string
  url?: string
  timeout?: string
}

/** Check a registration. `timeout` is the text of the input; empty means the runtime default (120 s). */
export function checkRemote(name: string, url: string, timeout: string): { remote?: A2aRemote; errors: RemoteErrors } {
  const errors: RemoteErrors = {}
  if (!NAME.test(name)) errors.name = '1 to 64 characters of a-z, 0-9 and -.'
  const u = url.trim()
  let parsed: URL | null = null
  try {
    parsed = new URL(u)
  } catch {
    errors.url = 'Enter a full URL such as https://agents.example.com/a2a.'
  }
  if (parsed) {
    if (parsed.username || parsed.password) errors.url = 'The URL may not carry credentials.'
    else if (parsed.protocol === 'http:' && !loopback(parsed.hostname)) {
      errors.url = 'Use https, or http to a loopback address.'
    } else if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      errors.url = 'Use https, or http to a loopback address.'
    }
  }
  const t = timeout.trim()
  let seconds: number | undefined
  if (t !== '') {
    const n = /^\d+$/.test(t) ? Number(t) : NaN
    if (!(n >= 1 && n <= MAX_TIMEOUT)) errors.timeout = `Whole seconds, 1 to ${MAX_TIMEOUT}.`
    else seconds = n
  }
  if (Object.keys(errors).length) return { errors }
  const remote: A2aRemote = { name, url: u }
  if (seconds !== undefined) remote.timeout_seconds = seconds
  return { remote, errors }
}

/** The host part of a remote's URL, for the egress allowlist reminder. Empty when the URL does not parse. */
export function remoteHost(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return ''
  }
}
