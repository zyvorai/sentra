// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
'use strict'
const { execFile } = require('node:child_process')
const path = require('node:path')
const { createHash } = require('node:crypto')

const revision = data => createHash('sha256').update(data).digest('hex')

function invoke(python, directory, request) {
  if (python !== 'python3' && !path.isAbsolute(python)) throw new Error('Choose an absolute Python path.')
  return new Promise((resolve, reject) => {
    const child = execFile(python, ['-I', path.join(__dirname, 'bridge.py'), directory],
      { timeout: 45000, maxBuffer: 1024 * 1024, shell: false }, (error, stdout) => {
        if (error) return reject(new Error('Sentra operation failed. Check the SDK, guest agent and file. Verify uncertain writes before retrying.'))
        try { resolve(JSON.parse(stdout)) } catch {
          reject(new Error('Invalid response from Sentra.'))
        }
      })
    child.stdin?.on('error', () => {}) // execFile reports process failure in its callback.
    child.stdin?.end(JSON.stringify(request))
  })
}

class Document {
  constructor(call, name, initial) {
    this.call = call
    this.name = name
    this.busy = false
    this.ctime = Date.now()
    this.update(Buffer.from(initial.text), initial.revision)
  }

  update(bytes, pin) {
    if (bytes.length > 65536 || bytes.includes(0) || revision(bytes) !== pin) throw new Error('Invalid file receipt.')
    this.bytes = Buffer.from(bytes)
    this.pin = pin
    this.mtime = Math.max(Date.now(), (this.mtime ?? 0) + 1)
  }

  async save(content, confirm) {
    if (this.busy) throw new Error('A save is already in progress.')
    const bytes = Buffer.from(content)
    const text = bytes.toString('utf8')
    if (bytes.length > 65536 || bytes.includes(0) || !Buffer.from(text).equals(bytes))
      throw new Error('Select UTF-8 text up to 64 KiB.')
    if (this.bytes.equals(bytes)) return
    this.busy = true
    try {
      if (!await confirm()) throw new Error('Save cancelled.')
      const result = await this.call({op:'save', name:this.name, text, revision:this.pin})
      if (result.conflict) throw new Error('Guest file changed. Run Sentra: Compare with Current Guest File before reopening.')
      this.update(bytes, result.revision)
    } finally { this.busy = false }
  }
}
module.exports = { Document, invoke, revision }
