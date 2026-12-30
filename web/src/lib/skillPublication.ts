// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import type { SkillPublication, SkillRecord } from '../api/agents'

const encoder = new TextEncoder()
export const fileLimit = 512 * 1024
export const bodyLimit = 2 * 1024 * 1024
export const maxFiles = 32
export interface Attachment {
  path: string
  executable: boolean
  source: Blob
}
export interface Draft {
  name: string
  scope: string
  description: string
  files: Attachment[]
}

function metadata(d: Draft) {
  const name = d.name.trim(),
    scope = d.scope.trim(),
    description = d.description.trim()
  return { name, ...(scope && { scope }), ...(description && { description }) }
}

// Base64 characters need no JSON escaping. Count the actual UTF-8 metadata
// separately so even an oversized bundle can be rejected before reading it.
export function requestBytes(d: Draft) {
  const files = d.files.map(({ path, executable }) => ({ path, executable, content_base64: '' }))
  return (
    encoder.encode(JSON.stringify({ ...metadata(d), files })).length +
    d.files.reduce((sum, f) => sum + 4 * Math.ceil(f.source.size / 3), 0)
  )
}

export function issues(d: Draft) {
  const errors: string[] = []
  const { name, scope, description } = metadata(d)
  const valid = /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/
  if (!valid.test(name) || name.length > 80)
    errors.push(
      'Use 1–80 letters, digits, underscores, hyphens or dots for the name. Do not start with a dot.',
    )
  if (scope && (!valid.test(scope) || scope.length > 40))
    errors.push('Use up to 40 name characters for the scope. Do not start with a dot.')
  if (description && Array.from(description).length > 500)
    errors.push('Keep the description within 500 characters.')
  if (d.files.length > maxFiles) errors.push('A skill can contain at most 32 files.')
  if (!d.files.some((f) => f.path === 'SKILL.md')) errors.push('Add SKILL.md at the top level.')
  const seen = new Set<string>()
  for (const [i, f] of d.files.entries()) {
    const parts = f.path.split('/')
    if (!/^[A-Za-z0-9._/-]{1,128}$/.test(f.path) || parts.some((p) => !p || p === '.' || p === '..'))
      errors.push(
        'File ' +
          (i + 1) +
          ' needs a relative path of up to 128 characters without empty or dot components.',
      )
    if (seen.has(f.path)) errors.push('Duplicate path · ' + f.path)
    seen.add(f.path)
    if (f.source.size > fileLimit) errors.push('File ' + (i + 1) + ' exceeds 512 KiB.')
  }
  for (const path of seen) {
    const parts = path.split('/')
    parts.pop()
    while (parts.length) {
      if (seen.has(parts.join('/'))) {
        errors.push('A file also serves as a directory for ' + path)
        break
      }
      parts.pop()
    }
  }
  if (requestBytes(d) > bodyLimit) errors.push('Encoded request exceeds the 2 MiB gateway limit.')
  return errors
}

/** The pasted `SKILL.sig`: undefined when empty, null when it is not one. */
export function readSignature(text: string) {
  if (!text.trim()) return undefined
  try {
    const { public_key, signature } = JSON.parse(text) as Record<string, unknown>
    return typeof public_key === 'string' && typeof signature === 'string' ? { public_key, signature } : null
  } catch {
    return null
  }
}

function base64(bytes: Uint8Array) {
  let text = ''
  for (let i = 0; i < bytes.length; i += 8192)
    text += String.fromCharCode(...bytes.subarray(i, i + 8192))
  return btoa(text)
}

// Match SkillStore::publish in agent-runtime/src/skills.rs. Paths are ASCII,
// so code unit order agrees with Rust's BTreeMap ordering.
export async function prepare(d: Draft) {
  const errors = issues(d)
  if (errors.length) throw Error(errors[0])
  if (!globalThis.crypto?.subtle)
    throw Error('Use HTTPS or localhost to calculate a version with Web Crypto.')
  const meta = metadata(d)
  const chunks: Uint8Array[] = [
    encoder.encode(meta.name),
    Uint8Array.of(31),
    encoder.encode(meta.scope ?? ''),
    Uint8Array.of(31),
  ]
  const body: SkillPublication = { ...meta, files: [] }
  const files: SkillRecord['files'] = []
  for (const { path, source, executable } of [...d.files].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  )) {
    const bytes = new Uint8Array(await source.arrayBuffer())
    const length = new Uint8Array(8)
    new DataView(length.buffer).setBigUint64(0, BigInt(bytes.length), false)
    chunks.push(encoder.encode(path), Uint8Array.of(0, Number(executable)), length, bytes)
    body.files.push({ path, executable, content_base64: base64(bytes) })
    files.push({ path, executable, size: bytes.length })
  }
  const input = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0))
  let offset = 0
  for (const chunk of chunks) {
    input.set(chunk, offset)
    offset += chunk.length
  }
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', input))
  const digest_sha256 = Array.from(hash, (n) => n.toString(16).padStart(2, '0')).join('')
  const record: SkillRecord = {
    ...meta,
    files,
    digest_sha256,
    version: digest_sha256.slice(0, 12),
    created_at: '',
  }
  return { body, record }
}

export function verified(expected: SkillRecord, actual: SkillRecord) {
  return (
    expected.name === actual.name &&
    expected.version === actual.version &&
    expected.digest_sha256 === actual.digest_sha256
  )
}
