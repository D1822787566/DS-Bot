import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createMossLiveScreen } from '../src/client/moss-live-screen.js'

function fixture(t, overrides = {}) {
  const requests = [], encoded = [], stopped = [], errors = [], output = [], frames = []
  const track = new EventTarget(); track.stop = () => stopped.push('track'); track.kind = 'video'
  const stream = { getTracks: () => [track], getVideoTracks: () => [track], getAudioTracks: () => [] }
  let onOutput, onError, pending
  const encoder = { encodeQueueSize: 0, configure: config => encoded.push(['config', config]), encode: (frame, options) => encoded.push(['frame', frame.timestamp, options]), close: () => stopped.push('encoder') }
  const reader = { read: () => { pending = Promise.withResolvers(); return pending.promise }, cancel: async () => { stopped.push('reader'); pending?.resolve({ done: true }) }, releaseLock() {} }
  const capture = createMossLiveScreen({
    getDisplayMedia: options => { requests.push(options); return Promise.resolve(stream) },
    createEncoder: callbacks => { onOutput = callbacks.output; onError = callbacks.error; return encoder },
    createProcessor: () => ({ readable: { getReader: () => reader } }),
    isConfigSupported: async config => ({ supported: true, config }),
    negotiate: async () => ({ codec: 'vp8', fps: 5, bitrate_kbps: 450, max_long_side: 640, keyframe_interval_ms: 1000 }),
    setEnabled: enabled => { output.push(['enabled', enabled]) },
    onFrame: frame => { output.push(['frame', frame]); return true }, onError: error => errors.push(error),
    sampleClock: () => 16000,
    ...overrides,
  })
  t.after(() => capture.stop())
  const tick = async () => { for (let i = 0; i < 15; i++) await Promise.resolve() }
  return { capture, requests, encoded, stopped, errors, output, encoder, track, stream, tick,
    frame: async timestamp => { const frame = { timestamp, displayWidth: 1200, displayHeight: 800, close() { frames.push(timestamp) } }; pending.resolve({ done: false, value: frame }); await tick(); return frame },
    chunk: (type = 'key', bytes = new Uint8Array([1, 2, 3])) => onOutput({ type, byteLength: bytes.length, timestamp: encoded.findLast(row => row[0] === 'frame')?.[1] ?? 0, copyTo: target => target.set(bytes) }),
    get closedFrames() { return frames }, error: () => onError(new Error('PRIVATE_CODEC_DETAIL')),
  }
}

test('construction is inert; start immediately requests explicit screen-only permission before awaiting negotiation', async t => {
  const f = fixture(t)
  assert.deepEqual(f.requests, [])
  const started = f.capture.start()
  assert.deepEqual(f.requests, [{ video: true, audio: false }])
  assert.equal(await started, true)
  assert.deepEqual(f.output, [['enabled', true]])
  f.capture.stop()
  assert.ok(f.stopped.includes('track'))
  assert.deepEqual(f.output.at(-1), ['enabled', false])
})

test('only negotiated VP8 frames are encoded with bounded rate, keyframes and actual sample-clock stamps', async t => {
  const f = fixture(t); await f.capture.start()
  await f.frame(0); await f.frame(100_000); await f.frame(250_000)
  assert.equal(f.encoded.filter(row => row[0] === 'frame').length, 2)
  assert.equal(f.encoded.find(row => row[0] === 'frame')[2].keyFrame, true)
  f.chunk()
  const packet = f.output.find(row => row[0] === 'frame')[1]
  assert.equal(packet.captureSamples, 16000)
  assert.equal(packet.keyFrame, true)
  assert.deepEqual([...packet.bytes], [1, 2, 3])
  assert.deepEqual(f.closedFrames, [0, 100_000, 250_000])
})

test('stop during permission or negotiation disposes late streams and never activates sharing', async t => {
  const permission = Promise.withResolvers()
  const f = fixture(t, { getDisplayMedia: () => permission.promise })
  const opening = f.capture.start(); f.capture.stop(); permission.resolve(f.stream)
  assert.equal(await opening, false)
  assert.ok(f.stopped.includes('track'))
  assert.equal(f.output.some(row => row[0] === 'enabled' && row[1]), false)
})

test('track-ended, codec failures and backlog release resources with sanitized errors', async t => {
  for (const reason of ['ended', 'codec', 'backlog']) {
    const f = fixture(t); await f.capture.start()
    if (reason === 'ended') f.track.dispatchEvent(new Event('ended'))
    if (reason === 'codec') f.error()
    if (reason === 'backlog') { f.encoder.encodeQueueSize = 3; await f.frame(0) }
    await f.tick()
    assert.ok(f.stopped.includes('track'))
    assert.equal(f.capture.snapshot().enabled, false)
    assert.doesNotMatch(JSON.stringify(f.errors), /PRIVATE_CODEC_DETAIL/)
    const before = f.output.length; f.chunk(); assert.equal(f.output.length, before)
  }
})

test('unsupported codecs, system audio and invalid negotiation cannot activate sharing', async t => {
  for (const negotiate of [async () => ({ codec: 'h264' }), async () => ({ codec: 'vp8', fps: 120 }), async () => { throw new Error('PRIVATE_UPSTREAM') }]) {
    const f = fixture(t, { negotiate })
    assert.equal(await f.capture.start(), false)
    assert.ok(f.stopped.includes('track'))
    assert.equal(f.output.some(row => row[0] === 'enabled' && row[1]), false)
  }
})

test('an unexpected system-audio track is stopped and never sent or enabled', async t => {
  const stopped = [], video = { stop: () => stopped.push('video') }, audio = { stop: () => stopped.push('audio') }
  const f = fixture(t, { getDisplayMedia: async () => ({ getTracks: () => [video, audio], getVideoTracks: () => [video], getAudioTracks: () => [audio] }) })
  assert.equal(await f.capture.start(), false)
  assert.deepEqual(stopped, ['video', 'audio'])
  assert.equal(f.output.some(row => row[0] === 'enabled' && row[1]), false)
})

test('a late negotiation cannot restart a revoked capture and double start cannot reprompt', async t => {
  const pending = Promise.withResolvers(), f = fixture(t, { negotiate: () => pending.promise })
  const opening = f.capture.start(); await f.tick()
  assert.equal(await f.capture.start(), false)
  assert.equal(f.requests.length, 1)
  f.capture.stop(); pending.resolve({ codec: 'vp8', fps: 5, bitrate_kbps: 450, max_long_side: 640, keyframe_interval_ms: 1000 })
  assert.equal(await opening, false)
  assert.ok(f.stopped.includes('track'))
  assert.equal(f.output.some(row => row[0] === 'enabled' && row[1]), false)
})

test('unsupported browser encoder on the first frame stops only screen resources', async t => {
  const f = fixture(t, { isConfigSupported: async () => ({ supported: false }) })
  await f.capture.start(); await f.frame(0)
  assert.equal(f.capture.snapshot().enabled, false)
  assert.ok(f.stopped.includes('encoder'))
  assert.deepEqual(f.closedFrames, [0])
})

test('encoded frame overflow or a rejected local send immediately disables sharing', async t => {
  for (const overflow of [true, false]) {
    const f = fixture(t, overflow ? {} : { onFrame: () => false })
    await f.capture.start(); await f.frame(0)
    f.chunk('key', new Uint8Array(overflow ? 512 * 1024 + 1 : 10))
    assert.equal(f.capture.snapshot().enabled, false)
    assert.deepEqual(f.output.at(-1), ['enabled', false])
  }
})
