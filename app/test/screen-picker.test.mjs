import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'

import { installScreenPicker, SCREEN_PICKER } from '../src/screen-picker.mjs'
const source = id => ({ id, name: `Source ${id}`, thumbnail: { toDataURL: () => 'data:image/png;base64,AAAA' } })
const tick = async () => { for (let i = 0; i < 10; i++) await Promise.resolve() }
const fixture = (options = {}) => {
  assert.equal(typeof installScreenPicker, 'function')
  const ipc = new EventEmitter(), contents = new EventEmitter(), window = new EventEmitter(), messages = [], responses = [], lookups = []
  const frame = { url: 'http://127.0.0.1:3000/', isDestroyed: () => false }
  contents.mainFrame = frame; contents.isDestroyed = () => false; contents.getURL = () => frame.url
  contents.send = (channel, body) => messages.push([channel, body])
  contents.session = { setDisplayMediaRequestHandler(handler) { this.handler = handler } }
  window.webContents = contents
  const stop = installScreenPicker({ window, ipcMain: ipc, origin: 'http://127.0.0.1:3000', platform: 'win32', getSources: async args => { lookups.push(args); return [source('window:1:0'), source('screen:0:0')] }, ...options })
  const request = patch => contents.session.handler({ frame, securityOrigin: 'http://127.0.0.1:3000', userGesture: true, videoRequested: true, audioRequested: false, ...patch }, value => responses.push(value))
  const reply = body => ipc.emit(SCREEN_PICKER.reply, { sender: contents, senderFrame: frame }, body)
  return { ipc, contents, window, frame, messages, responses, lookups, request, reply, stop }
}

test('screen picker stays inert until a user-activated display request, then grants exactly one selected source', async () => {
  const f = fixture()
  assert.equal(f.lookups.length, 0)
  f.request(); await tick()
  assert.equal(f.responses.length, 0)
  assert.deepEqual(f.lookups, [{ types: ['window', 'screen'], thumbnailSize: { width: 240, height: 150 }, fetchWindowIcons: false }])
  const [channel, chooser] = f.messages[0]
  assert.equal(channel, SCREEN_PICKER.request)
  assert.equal(chooser.sources.length, 2)
  assert.equal(chooser.sources.some(item => item.token === 'window:1:0'), false)
  f.reply({ ticket: chooser.ticket, token: chooser.sources[1].token })
  assert.equal(f.responses.length, 1)
  assert.deepEqual(f.responses[0], { video: { id: 'screen:0:0', name: 'Source screen:0:0' } })
  f.reply({ ticket: chooser.ticket, token: chooser.sources[0].token })
  assert.equal(f.responses.length, 1)
  f.stop()
})

for (const denied of ['audio', 'no-gesture', 'subframe', 'origin']) test(`display request refuses ${denied} before enumerating sources`, async () => {
  const f = fixture()
  f.request(denied === 'audio' ? { audioRequested: true } : denied === 'no-gesture' ? { userGesture: false } : denied === 'subframe' ? { frame: { url: f.frame.url } } : { securityOrigin: 'http://evil.test' })
  await tick()
  assert.deepEqual(f.responses, [null]); assert.equal(f.lookups.length, 0)
  f.stop()
})

test('untrusted sender, stale tickets and forged source IDs cannot choose or cancel the active source request', async () => {
  const f = fixture(); f.request(); await tick()
  const chooser = f.messages[0][1]
  f.ipc.emit(SCREEN_PICKER.reply, { sender: {}, senderFrame: f.frame }, { ticket: chooser.ticket, token: chooser.sources[0].token })
  f.ipc.emit(SCREEN_PICKER.reply, { sender: f.contents, senderFrame: {} }, { ticket: chooser.ticket, token: chooser.sources[0].token })
  f.reply({ ticket: 'old-ticket', token: chooser.sources[0].token })
  assert.equal(f.responses.length, 0)
  f.reply({ ticket: chooser.ticket, token: 'screen:99:0' })
  assert.deepEqual(f.responses, [null])
  f.stop()
})

test('navigation, renderer exit, explicit cancel and timeout revoke the pending chooser and ignore late source enumeration', async () => {
  for (const reason of ['navigation', 'renderer', 'cancel', 'timeout']) {
    const pending = Promise.withResolvers(), timers = []
    const f = fixture({ getSources: () => pending.promise, setTimer: fn => { timers.push(fn); return 0 }, clearTimer() {} })
    f.request()
    if (reason === 'navigation') f.contents.emit('did-start-navigation', {}, 'http://evil.test', false, true)
    if (reason === 'renderer') f.contents.emit('render-process-gone')
    if (reason === 'cancel') f.ipc.emit(SCREEN_PICKER.cancel, { sender: f.contents, senderFrame: f.frame })
    if (reason === 'timeout') timers[0]()
    pending.resolve([source('screen:0:0')]); await tick()
    assert.deepEqual(f.responses, [null])
    assert.equal(f.messages.some(([channel]) => channel === SCREEN_PICKER.request), false)
    f.stop()
  }
})

test('parallel requests cannot inherit a prior selection; cancellation invokes the original callback once', async () => {
  const f = fixture(); f.request(); f.request(); await tick()
  assert.deepEqual(f.responses, [null])
  const chooser = f.messages.find(([channel]) => channel === SCREEN_PICKER.request)[1]
  f.reply({ ticket: chooser.ticket, token: null })
  assert.deepEqual(f.responses, [null, null])
  f.request(); await tick()
  assert.notEqual(f.messages.filter(([channel]) => channel === SCREEN_PICKER.request).at(-1)[1].ticket, chooser.ticket)
  f.stop()
  assert.deepEqual(f.responses, [null, null, null])
  assert.equal(f.ipc.listenerCount(SCREEN_PICKER.reply), 0)
})
