import assert from 'node:assert/strict'
import { test } from 'node:test'

import { createMossLiveCapture } from '../src/client/moss-live-capture.js'
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b }); return { promise, resolve, reject } }
const tick = () => new Promise(resolve => setImmediate(resolve))
const setup = (options = {}) => {
  const calls = [], frames = [], errors = [], listeners = new Map()
  const track = { readyState: 'live', stopped: 0, stop() { this.stopped++ }, addEventListener(name, fn) { listeners.set(name, fn) }, removeEventListener(name) { listeners.delete(name) } }
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] }
  const source = { connect(node) { calls.push(['source-connect', node]) }, disconnect() { calls.push(['source-disconnect']) } }
  const port = { onmessage: null, postMessage(message) { calls.push(['post', message]) }, close() { calls.push(['port-close']) } }
  const node = { port, onprocessorerror: null, connect(destination) { calls.push(['node-connect', destination]) }, disconnect() { calls.push(['node-disconnect']) } }
  const context = { sampleRate: 16000, destination: {}, resume() { calls.push(['resume']); return Promise.resolve() }, close() { calls.push(['close']); return Promise.resolve() }, audioWorklet: { addModule(...args) { calls.push(['module', ...args]); return Promise.resolve() } }, createMediaStreamSource(value) { assert.equal(value, stream); calls.push(['source']); return source } }
  const capture = createMossLiveCapture({ workletUrl: '/api/bot/moss-live-capture-worklet.js', baseUrl: 'https://local.test/chat', createContext: config => { calls.push(['context', config]); return context }, getUserMedia: config => { calls.push(['media', config]); return Promise.resolve(stream) }, createNode: (...args) => { calls.push(['node', ...args]); return node }, onFrame: bytes => frames.push(bytes), onError: error => errors.push(error), ...options })
  const send = (sequence = 0, pcm = new ArrayBuffer(640)) => port.onmessage?.({ data: { type: 'frame', sequence, pcm } })
  return { capture, calls, frames, errors, track, stream, source, port, node, context, listeners, send }
}

test('capture factory is available and inert until explicit start', async () => {
  assert.equal(typeof createMossLiveCapture, 'function')
  const h = setup()
  assert.deepEqual(h.calls, [])
  assert.equal(h.capture.snapshot().state, 'idle')
  assert.equal(await h.capture.start(), true)
  assert.deepEqual(h.calls.find(c => c[0] === 'context')[1], { sampleRate: 16000 })
  assert.deepEqual(h.calls.find(c => c[0] === 'media')[1], { audio: { channelCount: 1, sampleRate: 16000, echoCancellation: true, noiseSuppression: true }, video: false })
  assert.deepEqual(h.calls.find(c => c[0] === 'module').slice(1), ['https://local.test/api/bot/moss-live-capture-worklet.js', { credentials: 'same-origin' }])
  const [, context, name, config] = h.calls.find(c => c[0] === 'node')
  assert.equal(context, h.context)
  assert.equal(name, 'moss-live-capture')
  assert.deepEqual(config, { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], channelCount: 1, channelCountMode: 'explicit', processorOptions: { maxInFlightFrames: 8 } })
  assert.ok(h.calls.some(c => c[0] === 'node-connect' && c[1] === h.context.destination))
  assert.equal(h.capture.snapshot().state, 'running')
  h.capture.stop()
})

test('silent PCM frames are forwarded unchanged and acknowledged after delivery', async () => {
  const pending = deferred()
  const delivered = []
  const h = setup({ onFrame: bytes => { delivered.push(bytes); return pending.promise } })
  await h.capture.start()
  h.send()
  assert.equal(delivered[0].byteLength, 640)
  assert.ok(delivered[0].every(byte => byte === 0))
  assert.equal(h.calls.filter(c => c[0] === 'post').length, 0)
  pending.resolve()
  await tick()
  assert.deepEqual(h.calls.find(c => c[0] === 'post')[1], { type: 'ack', sequence: 0 })
  h.capture.stop()
})

test('stop immediately cancels hanging permission and disposes a late stream', async () => {
  const permission = deferred()
  const h = setup({ getUserMedia: () => permission.promise })
  const pending = h.capture.start()
  await tick()
  assert.equal(h.capture.stop(), undefined)
  assert.equal(await pending, false)
  assert.equal(h.capture.snapshot().state, 'stopped')
  permission.resolve(h.stream)
  await tick()
  assert.equal(h.track.stopped, 1)
  assert.equal(h.calls.some(c => c[0] === 'source'), false)
  assert.deepEqual(h.errors, [])
})

for (const stage of ['resume', 'module']) test(`stop during ${stage} prevents late permission and graph creation`, async () => {
  const wait = deferred()
  const h = setup()
  if (stage === 'resume') h.context.resume = () => wait.promise
  else h.context.audioWorklet.addModule = () => wait.promise
  const pending = h.capture.start()
  await tick()
  h.capture.stop()
  assert.equal(await pending, false)
  wait.resolve()
  await tick()
  assert.equal(h.calls.some(c => c[0] === 'media'), false)
  assert.equal(h.calls.some(c => c[0] === 'node'), false)
})

test('stop releases graph, tracks and context once and stale callbacks cannot send', async () => {
  const h = setup()
  await h.capture.start()
  const message = h.port.onmessage, processorError = h.node.onprocessorerror, ended = h.listeners.get('ended')
  h.capture.stop(); h.capture.stop()
  message({ data: { type: 'frame', sequence: 0, pcm: new ArrayBuffer(640) } })
  processorError(); ended()
  assert.equal(h.track.stopped, 1)
  for (const name of ['close', 'source-disconnect', 'node-disconnect', 'port-close']) assert.equal(h.calls.filter(c => c[0] === name).length, 1)
  assert.deepEqual(h.frames, [])
  assert.deepEqual(h.errors, [])
})

test('restart cannot be revived or stopped by old permission or callback completions', async () => {
  const permission = deferred()
  let count = 0
  const h = setup({ getUserMedia: () => ++count === 1 ? permission.promise : Promise.resolve(h.stream) })
  const first = h.capture.start()
  await tick()
  h.capture.stop()
  assert.equal(await first, false)
  assert.equal(await h.capture.start(), true)
  const lateTrack = { stop() { this.stopped = true } }
  permission.resolve({ getTracks: () => [lateTrack] })
  await tick()
  assert.equal(lateTrack.stopped, true)
  assert.equal(h.capture.snapshot().state, 'running')
  h.send()
  assert.equal(h.frames.length, 1)
  h.capture.stop()
})

test('concurrent starts share the same initialization', async () => {
  const h = setup()
  const a = h.capture.start(), b = h.capture.start()
  assert.equal(a, b)
  assert.equal(await a, true)
  assert.equal(await h.capture.start(), true)
  assert.equal(h.calls.filter(c => c[0] === 'context').length, 1)
  h.capture.stop()
})

for (const signal of ['ended', 'processorerror', 'worklet-overrun']) test(`${signal} fails closed with sanitized error`, async () => {
  const h = setup()
  await h.capture.start()
  if (signal === 'ended') h.listeners.get('ended')()
  else if (signal === 'processorerror') h.node.onprocessorerror({ message: 'private driver information' })
  else h.port.onmessage({ data: { type: 'error', code: 'microphone_backpressure', private: 'hidden' } })
  assert.equal(h.capture.snapshot().state, 'failed')
  assert.equal(h.track.stopped, 1)
  assert.deepEqual(h.errors, [{ code: signal === 'worklet-overrun' ? 'microphone_backpressure' : 'microphone_unavailable' }])
})

for (const value of ['https://remote.test/w.js', 'blob:https://local.test/abc', 'data:text/javascript,0']) test(`unsafe worklet URL ${value.split(':')[0]} never opens devices`, async () => {
  const h = setup({ workletUrl: value })
  assert.equal(await h.capture.start(), false)
  assert.deepEqual(h.calls, [])
  assert.deepEqual(h.errors, [{ code: 'microphone_unavailable' }])
})

for (const value of [undefined, null, '']) test('missing worklet URL never opens devices', async () => {
  const h = setup({ workletUrl: value })
  assert.equal(await h.capture.start(), false)
  assert.deepEqual(h.calls, [])
})

test('unexpected sample rate is rejected instead of sending incorrectly labelled audio', async () => {
  const h = setup()
  h.context.sampleRate = 48000
  assert.equal(await h.capture.start(), false)
  assert.equal(h.calls.some(c => c[0] === 'media'), false)
  assert.equal(h.calls.filter(c => c[0] === 'close').length, 1)
  assert.deepEqual(h.errors, [{ code: 'microphone_unavailable' }])
})

for (const bad of [new ArrayBuffer(2), new Uint8Array(640), null]) test('malformed worklet PCM closes capture', async () => {
  const h = setup()
  await h.capture.start()
  h.send(0, bad)
  assert.deepEqual(h.frames, [])
  assert.deepEqual(h.errors, [{ code: 'microphone_invalid_frame' }])
  assert.equal(h.track.stopped, 1)
})

test('main-thread in-flight cap rejects overflow even with an uncooperative processor', async () => {
  const pending = deferred()
  const h = setup({ maxInFlightFrames: 2, onFrame: () => pending.promise })
  await h.capture.start()
  h.send(0); h.send(1); h.send(2)
  assert.deepEqual(h.errors, [{ code: 'microphone_backpressure' }])
  assert.equal(h.track.stopped, 1)
  pending.resolve()
  await tick()
  assert.equal(h.calls.filter(c => c[0] === 'post' && c[1].type === 'ack').length, 0)
})

test('delivery rejection stops capture without propagating private callback errors', async () => {
  const h = setup({ onFrame: () => Promise.reject(new Error('private transport detail')) })
  await h.capture.start()
  h.send()
  await tick()
  assert.deepEqual(h.errors, [{ code: 'microphone_delivery_failed' }])
  assert.equal(h.track.stopped, 1)
})

test('permission rejection is observed even after cancellation', async () => {
  const permission = deferred()
  const h = setup({ getUserMedia: () => permission.promise })
  const pending = h.capture.start()
  await tick()
  h.capture.stop()
  assert.equal(await pending, false)
  permission.reject(new Error('private device detail'))
  await tick()
  assert.deepEqual(h.errors, [])
})

for (const stage of ['resume', 'module', 'permission', 'source', 'node']) test(`failure during ${stage} cleans up acquired resources`, async () => {
  const broken = () => { throw new Error('private device information') }
  const h = setup(stage === 'permission' ? { getUserMedia: broken } : stage === 'node' ? { createNode: broken } : {})
  if (stage === 'resume') h.context.resume = broken
  if (stage === 'module') h.context.audioWorklet.addModule = broken
  if (stage === 'source') h.context.createMediaStreamSource = broken
  assert.equal(await h.capture.start(), false)
  assert.equal(h.capture.snapshot().state, 'failed')
  assert.equal(h.calls.filter(c => c[0] === 'close').length, 1)
  assert.equal(h.track.stopped, ['source', 'node'].includes(stage) ? 1 : 0)
  assert.deepEqual(h.errors, [{ code: 'microphone_unavailable' }])
})

test('context resume begins in the explicit start call stack', async () => {
  const h = setup()
  const pending = h.capture.start()
  assert.deepEqual(h.calls.map(c => c[0]), ['context', 'resume'])
  await pending
  h.capture.stop()
})

test('frame rejection by transport closes instead of acknowledging dropped audio', async () => {
  const h = setup({ onFrame: () => false })
  await h.capture.start()
  h.send()
  await tick()
  assert.deepEqual(h.errors, [{ code: 'microphone_backpressure' }])
  assert.equal(h.calls.some(c => c[0] === 'post' && c[1].type === 'ack'), false)
})

test('duplicate and skipped sequences are rejected without a second delivery', async () => {
  for (const sequence of [0, 2]) {
    const h = setup()
    await h.capture.start()
    h.send(0)
    await tick()
    h.send(sequence)
    assert.equal(h.frames.length, 1)
    assert.deepEqual(h.errors, [{ code: 'microphone_invalid_frame' }])
  }
})

test('old delivery completion cannot acknowledge a new capture generation', async () => {
  const waiting = deferred()
  let deliveries = 0
  const h = setup({ onFrame: () => ++deliveries === 1 ? waiting.promise : undefined })
  await h.capture.start()
  h.send()
  h.capture.stop()
  await h.capture.start()
  waiting.resolve()
  await tick()
  assert.equal(h.capture.snapshot().state, 'running')
  assert.equal(h.calls.some(c => c[0] === 'post' && c[1].type === 'ack'), false)
  h.send()
  await tick()
  assert.equal(h.calls.filter(c => c[0] === 'post' && c[1].type === 'ack').length, 1)
  h.capture.stop()
})

test('already ended audio track never attaches a graph', async () => {
  const h = setup()
  h.track.readyState = 'ended'
  assert.equal(await h.capture.start(), false)
  assert.equal(h.track.stopped, 1)
  assert.equal(h.calls.some(c => c[0] === 'source'), false)
})

test('cleanup continues when individual device cleanup methods throw', async () => {
  const h = setup()
  await h.capture.start()
  h.node.disconnect = h.source.disconnect = h.track.removeEventListener = () => { throw new Error('already released') }
  h.context.close = () => Promise.reject(new Error('already closed'))
  h.capture.stop()
  await tick()
  assert.equal(h.track.stopped, 1)
  assert.equal(h.capture.snapshot().state, 'stopped')
  assert.deepEqual(h.errors, [])
})
