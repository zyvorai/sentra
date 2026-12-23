// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { Document, revision, invoke } = require('../transport')
const { register } = require('../extension')
const version = text => ({text, revision:revision(text)})

test('cancel, conflict, corrupt receipt and invalid content leave revision intact', async () => {
  let calls = 0
  const doc = new Document(async () => ++calls === 1 ? {conflict:true} : {revision:'bad'}, 'file', version('a'))
  await doc.save(Buffer.from('a'), assert.fail)
  await assert.rejects(doc.save(Buffer.from('b'), () => false), /cancelled/)
  for (const bytes of [Buffer.alloc(65537, 65), Buffer.from([255]), Buffer.from([0])])
    await assert.rejects(doc.save(bytes, assert.fail), /UTF-8/)
  assert.equal(calls, 0)
  await assert.rejects(doc.save(Buffer.from('b'), () => true), /changed/)
  await assert.rejects(doc.save(Buffer.from('b'), () => true), /receipt/)
  assert.equal(doc.pin, revision('a'))
  assert.equal(doc.bytes.toString(), 'a')
})

test('overlapping saves cannot proceed', async () => {
  const doc = new Document(async req => version(req.text), 'file', version('a'))
  const first = doc.save(Buffer.from('b'), () => true)
  await assert.rejects(doc.save(Buffer.from('c'), () => true), /progress/)
  await first
  assert.equal(doc.pin, revision('b'))
})

test('failed interpreter launch', async () => {
  assert.throws(() => invoke('./relative', '/', {}), /absolute/)
  await assert.rejects(invoke('/nonexistent/sentra-python', '/', {}), /operation failed/)
})

test('open, compare, write, checkpoint and close selected document', async () => {
  let fs, close, diff, confirmation, request, error
  const handlers = {}
  const window = {
    showOpenDialog:async () => [{scheme:'file', fsPath:'/tmp/vm'}],
    showQuickPick:async choices => choices.at(-1),
    showTextDocument:async document => { window.activeTextEditor = {document} },
    showWarningMessage:async () => confirmation,
    showErrorMessage:async message => { error = message },
    showInformationMessage:async () => {}, showInputBox:async () => 'before'
  }
  const workspace = {
    isTrusted:false, getConfiguration:() => ({get:() => 'python3'}),
    registerFileSystemProvider:(_, provider) => { fs = provider },
    onDidCloseTextDocument:fn => { close = fn },
    openTextDocument:async uri => ({uri})
  }
  const commands = {
    registerCommand:(id, fn) => { handlers[id] = fn },
    executeCommand:async (...args) => { diff = args }
  }
  const fail = () => new Error('denied')
  register({workspace, window, commands, EventEmitter:class { fire() {} }, Disposable:class {},
    Uri:{from:obj => ({toString:() => JSON.stringify(obj)})}, FileChangeType:{Changed:1},
    FileType:{File:1}, FilePermission:{Readonly:1},
    FileSystemError:{FileNotFound:fail, NoPermissions:fail, Unavailable:msg => new Error(msg)}
  }, {subscriptions:[]}, async (_, directory, req) => {
    assert.equal(directory, '/tmp/vm')
    request = req
    if (req.op === 'list') return req.name ? [['file', 'file']] : [['src', 'dir']]
    if (req.op === 'read') return version('original')
    if (req.op === 'save') return version(req.text)
    return true
  })
  await handlers['sentra.open']()
  assert.match(error, /trusted/)
  assert.equal(request, undefined)
  workspace.isTrusted = true
  await handlers['sentra.open']()
  assert.equal(request.name, 'src/file')
  const {uri} = window.activeTextEditor.document
  assert.throws(() => fs.readFile('other'), /denied/)
  const write = target => fs.writeFile(target, Buffer.from('new'), {overwrite:true})
  await assert.rejects(write(uri), /cancelled/)
  confirmation = 'Save to Guest'
  await write(uri)
  assert.equal(request.revision, revision('original'))
  await handlers['sentra.diff']()
  assert.equal(diff[0], 'vscode.diff')
  assert.equal(diff[2], uri)
  assert.equal(fs.stat(diff[1]).permissions, 1)
  await assert.rejects(write(diff[1]), /denied/)
  assert.equal(fs.readFile(uri).toString(), 'new')
  confirmation = 'Checkpoint'
  await handlers['sentra.checkpoint']()
  assert.deepEqual(request, {op:'checkpoint', name:'before'})
  close({uri})
  assert.throws(() => fs.readFile(uri), /denied/)
})

test('runtime approval requires confirmation and uses the selected record digest', async () => {
  const handlers = {}, calls = []
  let choice
  const window = {
    showInputBox:async ({prompt}) => prompt.startsWith('Session') ? 'sid' : 'test',
    showQuickPick:async rows => rows[0], showErrorMessage:assert.fail,
    showWarningMessage:async () => choice, showInformationMessage:async () => {}
  }
  const workspace = {isTrusted:true, getConfiguration:() => ({get:() => 'python3'}),
    registerFileSystemProvider:() => {}, onDidCloseTextDocument:() => {}}
  register({workspace, window, EventEmitter:class {}, Disposable:class {},
    commands:{registerCommand:(id,fn) => { handlers[id] = fn }}},
    {subscriptions:[]}, async (_, directory, request) => {
      assert.equal(directory, '--runtime')
      calls.push(request.action)
      if (request.action.op === 'pending') return [{id:'one', review:'pin'}]
      return {decision:'approved'}
    })
  await handlers['sentra.review']()
  assert.equal(calls.length, 1)
  choice = 'Approve Once'
  await handlers['sentra.review']()
  assert.deepEqual(calls.at(-1), {op:'decide', session:'sid', review:'pin', decision:'approved'})
})
