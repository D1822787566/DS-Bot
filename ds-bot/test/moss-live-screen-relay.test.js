import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createMossLiveScreenRelay } from '../src/host/moss-live-screen.js'

const media = { codec: 'vp8', fps: 5, bitrate_kbps: 450, max_long_side: 960, keyframe_interval_ms: 2000 }
const negotiated = () => ({ error: '', playback: 'client', input_audio: { format: 'pcm16', sample_rate: 16000, channels: 1 }, output_audio: { format: 'pcm16', sample_rate: 48000, channels: 1 }, video: { stream: media } })
function fixture(t) {
  const upstream = [], local = [], timers = new Set()
  let current = true
  const relay = createMossLiveScreenRelay({ valid: () => current, upstream: value => { upstream.push(value); return true },
    local: value => { local.push(value); return true }, setTimer: fn => { timers.add(fn); return fn }, clearTimer: fn => timers.delete(fn) })
  t.after(() => relay.close())
  return { relay, upstream, local, timers, revoke: () => { current = false },
    negotiate() { relay.client({ action: 'screen.prepare' }); relay.server({ action: 'media.configured', data: negotiated() }) } }
}
test('screen negotiation is explicit and never starts billing or captures a device', t => {
  const f = fixture(t)
  assert.deepEqual(f.upstream, [])
  assert.equal(f.relay.client({ action: 'screen.prepare' }), true)
  assert.equal(f.upstream[0].action, 'media.mode')
  assert.deepEqual(f.upstream[0], { action: 'media.mode', binary_protocol: 'tagged-v1' })
  assert.equal(f.upstream.some(event => event.action === 'video.state'), false)
  assert.equal(f.relay.server({ action: 'media.configured', data: negotiated() }), true)
  assert.deepEqual(f.local.at(-1), { kind: 'screen-configured', config: media })
  assert.equal(f.timers.size, 0)
})
test('only explicit enabled negotiated screen sends video.state with no system audio', t => {
  const f = fixture(t)
  assert.equal(f.relay.enabled, false)
  assert.equal(f.relay.client({ action: 'screen.state', enabled: true }), false)
  f.negotiate()
  assert.equal(f.relay.client({ action: 'screen.state', enabled: true, audio: true, source: 'camera' }), false)
  assert.equal(f.relay.client({ action: 'screen.state', enabled: true }), true)
  assert.equal(f.relay.enabled, true)
  assert.deepEqual(f.upstream.at(-1), { action: 'video.state', source: 'screen', enabled: true, audio: false })
  f.relay.client({ action: 'screen.state', enabled: false })
  assert.equal(f.relay.enabled, false)
  assert.deepEqual(f.upstream.at(-1), { action: 'video.state', source: 'screen', enabled: false, audio: false })
})
test('uplink tagged audio remains tagged after screen stops; downlink audio is never rewritten', t => {
  const f = fixture(t)
  assert.deepEqual([...f.relay.audio(new Uint8Array([1, 2]))], [1, 2])
  f.negotiate()
  f.relay.client({ action: 'screen.state', enabled: false })
  assert.deepEqual([...f.relay.audio(new Uint8Array([1, 2]))], [0, 1, 2])
})
test('VP8 frames use exact little-endian sample counts and first-keyframe enforcement', t => {
  const f = fixture(t); f.negotiate(); f.relay.client({ action: 'screen.state', enabled: true })
  const frame = { action: 'screen.frame', captureSamples: 16000, keyFrame: false, data: 'AQID' }
  assert.equal(f.relay.client(frame), false)
  assert.equal(f.relay.client({ ...frame, keyFrame: true }), true)
  const bytes = f.upstream.at(-1)
  assert.equal(bytes[0], 6)
  assert.equal(new DataView(bytes.buffer, bytes.byteOffset).getBigUint64(1, true), 16000n)
  assert.equal(bytes[9], 1)
  assert.deepEqual([...bytes.subarray(10)], [1, 2, 3])
  assert.equal(f.relay.client({ ...frame, captureSamples: 15999 }), false)
})

test('duplicate enabled state cannot rewind frames, and negotiated FPS rejects equal or too-close capture clocks', t => {
  const f = fixture(t); f.negotiate(); f.relay.client({ action: 'screen.state', enabled: true })
  const frame = { action: 'screen.frame', captureSamples: 16000, keyFrame: true, data: 'AQID' }
  assert.equal(f.relay.client(frame), true)
  assert.equal(f.relay.client(frame), false)
  assert.equal(f.relay.client({ ...frame, captureSamples: 16001 }), false)
  assert.equal(f.relay.client({ action: 'screen.state', enabled: true }), true)
  assert.equal(f.relay.client({ ...frame, captureSamples: 0 }), false)
  assert.equal(f.relay.client({ ...frame, captureSamples: 19200 }), true)
  assert.equal(f.relay.client({ ...frame, captureSamples: 10 ** 9 }), false)
})

test('screen negotiation cannot change client playback or PCM decoding invariants', t => {
  for (const mutation of [data => { data.playback = 'server' }, data => { data.input_audio.sample_rate = 48000 }, data => { data.output_audio.format = 'opus' }]) {
    const f = fixture(t); f.relay.client({ action: 'screen.prepare' })
    const data = negotiated(); mutation(data)
    f.relay.server({ action: 'media.configured', data })
    assert.equal(f.local.at(-1).kind, 'screen-error')
    assert.equal(f.relay.client({ action: 'screen.state', enabled: true }), false)
  }
})
test('unsupported negotiation or deadline leaves voice usable without enabling video', t => {
  for (const data of [{ error: 'unsupported_codec' }, { error: '', video: { stream: { ...media, codec: 'h264' } } }]) {
    const f = fixture(t); f.relay.client({ action: 'screen.prepare' }); assert.equal(f.relay.server({ action: 'media.configured', data }), true)
    assert.equal(f.local.at(-1).kind, 'screen-error')
    assert.equal(f.relay.client({ action: 'screen.state', enabled: true }), false)
    assert.deepEqual([...f.relay.audio(new Uint8Array([1, 2]))], [0, 1, 2])
  }
  const f = fixture(t); f.relay.client({ action: 'screen.prepare' }); [...f.timers][0]()
  assert.equal(f.local.at(-1).kind, 'screen-error')
})
test('revoked or closed relay cannot enable or transmit; malformed payloads cannot become arbitrary binary', t => {
  const f = fixture(t); f.negotiate(); f.relay.client({ action: 'screen.state', enabled: true })
  for (const data of ['!', '', 'AQI', 'AQID'.repeat(200_000)]) assert.equal(f.relay.client({ action: 'screen.frame', captureSamples: 1, keyFrame: true, data }), false)
  f.revoke(); const count = f.upstream.length
  assert.equal(f.relay.client({ action: 'screen.state', enabled: true }), false)
  assert.equal(f.upstream.length, count)
})
