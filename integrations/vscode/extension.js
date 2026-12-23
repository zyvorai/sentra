// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
'use strict'
const { randomUUID } = require('node:crypto')
const { Document, invoke } = require('./transport')

function register(v, context, run = invoke) {
  const { workspace, window, commands, FileSystemError: ErrorFS } = v
  const sessions = new Map()
  const changes = new v.EventEmitter()
  function lookup(uri) {
    const doc = sessions.get(uri.toString())
    if (!doc) throw ErrorFS.FileNotFound(uri)
    return doc
  }
  function deny() { throw ErrorFS.NoPermissions() }
  function attach(call, name, initial, readonly = false) {
    const uri = v.Uri.from({scheme:'sentra-vm', authority:randomUUID(), path:'/' + name})
    const doc = new Document(call, name, initial)
    doc.readonly = readonly
    sessions.set(uri.toString(), doc)
    return uri
  }
  const provider = {
    onDidChangeFile: changes.event,
    watch: () => new v.Disposable(() => {}),
    stat(uri) {
      const doc = lookup(uri)
      return {type:v.FileType.File, size:doc.bytes.length, ctime:doc.ctime, mtime:doc.mtime,
        permissions:doc.readonly ? v.FilePermission.Readonly : undefined}
    },
    readFile: uri => Buffer.from(lookup(uri).bytes),
    async writeFile(uri, content, options) {
      const doc = lookup(uri)
      if (doc.readonly || !options.overwrite || !workspace.isTrusted) deny()
      try {
        await doc.save(content, async () => {
          const selection = await window.showWarningMessage('Replace ' + doc.name + ' in the guest?',
            {modal:true, detail:doc.call.directory}, 'Save to Guest')
          return selection === 'Save to Guest' && workspace.isTrusted && sessions.get(uri.toString()) === doc
        })
        changes.fire([{type:v.FileChangeType.Changed, uri}])
      } catch (error) { throw ErrorFS.Unavailable(error.message) }
    },
    readDirectory:deny, createDirectory:deny, rename:deny, delete:deny
  }
  context.subscriptions.push(changes, workspace.registerFileSystemProvider('sentra-vm', provider,
    {isCaseSensitive:true}), workspace.onDidCloseTextDocument(({uri}) => sessions.delete(uri.toString())),
    new v.Disposable(() => sessions.clear()))

  function command(id, action) {
    context.subscriptions.push(commands.registerCommand(id, async () => {
      if (!workspace.isTrusted) return window.showErrorMessage('Sentra requires a trusted workspace.')
      try { await action() } catch (error) { await window.showErrorMessage(error.message) }
    }))
  }
  async function runtime() {
    const url = await window.showInputBox({prompt:'Runtime URL (HTTPS or loopback)', value:'http://127.0.0.1:9096'})
    if (!url) return
    const token = await window.showInputBox({prompt:'Bearer token for this command (empty for local)', password:true})
    if (token === undefined) return
    const python = workspace.getConfiguration('sentra').get('pythonPath', 'python3')
    return action => {
      if (!workspace.isTrusted) throw new Error('Workspace trust changed.')
      return run(python, '--runtime', {url, token, action})
    }
  }
  command('sentra.launch', async () => {
    const call = await runtime()
    if (!call) return
    const agent = await window.showInputBox({prompt:'Deployed agent name'})
    if (!agent) return
    const pin = await window.showInputBox({prompt:'Full SHA-256 deployment digest'})
    if (!pin) return
    const input = await window.showInputBox({prompt:'Task text sent to this agent'})
    if (!input) return
    const request_id = randomUUID()
    if (await window.showWarningMessage('Start a verified session?', {modal:true,
      detail:JSON.stringify({agent,pin,request_id,input})}, 'Launch') !== 'Launch') return
    const reply = await call({op:'launch', request:{agent, expected_digest_sha256:pin, input, request_id}})
    await window.showInformationMessage('Sentra ' + reply.state + ' · ' + (reply.session_id || request_id))
  })
  command('sentra.watch', async () => {
    const session = await window.showInputBox({prompt:'Session UUID'})
    if (!session) return
    const call = await runtime()
    if (!call) return
    await window.withProgress({location:v.ProgressLocation.Notification, cancellable:true,
      title:'Sentra ' + session}, async (progress, cancel) => {
      for (let i = 0; i < 60 && !cancel.isCancellationRequested; i++) {
        const row = await call({op:'status', session})
        progress.report({message:row.status + ' · event ' + row.sequence})
        if (['completed','failed','expired','cancelled'].includes(row.status)) {
          await window.showInformationMessage('Sentra ' + session + ' · ' + row.status)
          return
        }
        await new Promise(resolve => setTimeout(resolve, 2000))
      }
    })
  })
  command('sentra.review', async () => {
    const session = await window.showInputBox({prompt:'Session UUID'})
    if (!session) return
    const call = await runtime()
    if (!call) return
    const rows = await call({op:'pending', session})
    if (!rows.length) return window.showInformationMessage('No pending approvals.')
    const item = await window.showQuickPick(rows.map(row => ({label:row.id,row})))
    if (!item) return
    const detail = JSON.stringify(item.row, null, 2).replace(/[^\x20-\x7e\n]/g,
      c => '\\u' + c.charCodeAt(0).toString(16).padStart(4,'0'))
    if (detail.length > 3000) throw new Error('Large preview. Review this decision in the runtime console.')
    const choice = await window.showWarningMessage('Review the complete action before deciding.',
      {modal:true, detail}, 'Approve Once', 'Deny')
    if (!['Approve Once','Deny'].includes(choice)) return
    const result = await call({op:'decide', session, review:item.row.review,
      decision:choice === 'Approve Once' ? 'approved' : 'denied'})
    if (result.apply_error) throw new Error('Decision recorded but application failed. Inspect the runtime.')
    await window.showInformationMessage('Sentra decision recorded: ' + result.decision)
  })
  command('sentra.open', async () => {
    const [folder] = await window.showOpenDialog({canSelectFiles:false, canSelectFolders:true,
      canSelectMany:false, openLabel:'Select Trusted Sentra Machine Directory'}) || []
    if (!folder) return
    if (folder.scheme !== 'file') throw new Error('Select a local machine directory.')
    const python = workspace.getConfiguration('sentra').get('pythonPath', 'python3')
    const call = request => run(python, folder.fsPath, request)
    call.directory = folder.fsPath
    let name = ''
    while (true) {
      const entries = await call({op:'list', name})
      const choices = entries.map(([leaf, kind]) => ({
        label:leaf, description:kind, kindName:kind, name:name ? name + '/' + leaf : leaf
      }))
      if (name) choices.unshift({label:'..', kindName:'dir', name:name.split('/').slice(0,-1).join('/')})
      if (!choices.length) return window.showInformationMessage('No visible files in the guest workspace.')
      const item = await window.showQuickPick(choices, {title:'Guest workspace /' + name})
      if (!item) return
      name = item.name
      if (item.kindName === 'file') break
    }
    const uri = attach(call, name, await call({op:'read', name}))
    try {
      await window.showTextDocument(await workspace.openTextDocument(uri), {preview:false})
    } catch (error) { sessions.delete(uri.toString()); throw error }
  })

  function active() {
    const uri = window.activeTextEditor?.document.uri
    if (!uri || lookup(uri).readonly) throw new Error('Select an open Sentra editor.')
    return [uri, lookup(uri)]
  }
  command('sentra.diff', async () => {
    const [uri, doc] = active()
    const snapshot = attach(doc.call, doc.name, await doc.call({op:'read', name:doc.name}), true)
    try { await commands.executeCommand('vscode.diff', snapshot, uri, doc.name + ' (guest ↔ editor)') }
    catch (error) { sessions.delete(snapshot.toString()); throw error }
  })
  command('sentra.checkpoint', async () => {
    const [, doc] = active()
    const name = await window.showInputBox({prompt:'Checkpoint name',
      validateInput:value => /^[A-Za-z][A-Za-z0-9_-]{0,47}$/.test(value) ? null : 'Use a letter followed by up to 47 letters, digits, _ or -.'})
    if (!name) return
    if (await window.showWarningMessage('Capture guest RAM and disk, including secrets? Unsaved editor changes are excluded.',
      {modal:true, detail:doc.call.directory}, 'Checkpoint') !== 'Checkpoint') return
    await doc.call({op:'checkpoint', name})
    await window.showInformationMessage('Created checkpoint ' + name)
  })
}
module.exports = { register, activate:context => register(require('vscode'), context) }
