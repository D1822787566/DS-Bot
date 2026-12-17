import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createMossLivePlayer } from '../src/client/moss-live-player.js'

class Context {
  currentTime = 0
  state = 'running'
  sources = []
  destination = {}
  resume = async () => {}
  close = async () => { this.state = 'closed' }
  createBuffer(channels, frames, rate) {
    assert.equal(channels, 1); assert.equal(rate, 48000)
    return { samples: new Float32Array(frames), getChannelData() { return this.samples } }
  }
  createBufferSource() {
    const source = { connect() {}, disconnect() { this.disconnected = true }, start(at) { this.at = at }, stop() { this.stopped = true; this.onended?.() }, onended: null }
    this.sources.push(source)
    return source
  }
}
const frame = (chunkId = 'c1') => ({ type: 'audio', runId: 'r1', turnId: 't1', chunkId, audio: new Uint8Array([0, 128, 255, 127, ...new Uint8Array(9596)]), durationMs: 100 })
const setup = () => {
  const context = new Context()
  const played = [], stopped = [], errors = []
  let opened = 0
  const player = createMossLivePlayer({ createContext: () => { opened++; return context }, onChunkPlayed: ref => played.push(ref), onStopped: ref => stopped.push(ref), onError: ref => errors.push(ref) })
  return { context, player, played, stopped, errors, opened: () => opened }
}

test('player bounds audio queued behind a stalled device and releases the budget on flush', async () => {
  const context = new Context()
  let resume
  context.resume = () => new Promise(resolve => { resume = resolve })
  const player = createMossLivePlayer({ createContext: () => context, maxQueuedBytes: 9600 })
  const first = player.enqueue(frame('c1'))
  await assert.rejects(Promise.race([player.enqueue(frame('c2')), new Promise((resolve, reject) => setTimeout(() => reject(new Error('audio backlog was not bounded')), 50))]), /backlog exceeded/i)
  player.flush({ runId: 'r1', turnId: 't1' })
  resume()
  await first
  await player.enqueue({ ...frame('c3'), runId: 'r2', turnId: 't2' })
  await player.close()
})

test('constructing a player never opens an audio device; explicit enqueue decodes PCM', async () => {
  const h = setup()
  assert.equal(h.opened(), 0)
  await h.player.enqueue(frame())
  assert.equal(h.opened(), 1)
  assert.equal(h.context.sources[0].buffer.samples[0], -1)
  assert.equal(h.context.sources[0].buffer.samples[1], 32767 / 32768)
  assert.deepEqual(h.played, [])
  h.context.currentTime = 0.1
  h.context.sources[0].onended()
  assert.deepEqual(h.played, [{ runId: 'r1', turnId: 't1', chunkId: 'c1' }])
  await h.player.close()
  assert.equal(h.context.state, 'closed')
})

test('chunks are scheduled without gaps and acknowledged only after their actual end', async () => {
  const h = setup()
  await h.player.enqueue(frame('c1'))
  await h.player.enqueue(frame('c2'))
  assert.equal(h.context.sources[1].at, 0.1)
  h.context.currentTime = 0.15
  h.context.sources[0].onended()
  h.player.flush({ runId: 'r1', turnId: 't1' })
  assert.deepEqual(h.played.map(ref => ref.chunkId), ['c1'])
  assert.ok(Math.abs(h.stopped[0].playedAudioMs - 50) < 0.001)
  assert.equal(h.context.sources[1].stopped, true)
  h.context.sources[1].onended?.()
  assert.equal(h.played.length, 1)
  h.player.flush({ runId: 'r1', turnId: 't1' })
  assert.equal(h.stopped.length, 1)
})

test('flush before AudioContext resumes reports zero and drops late initialization', async () => {
  const h = setup()
  let resume
  h.context.resume = () => new Promise(resolve => { resume = resolve })
  const pending = h.player.enqueue(frame())
  await Promise.resolve()
  h.player.flush({ runId: 'r1', turnId: 't1' })
  assert.equal(h.stopped[0].playedAudioMs, 0)
  resume()
  await pending
  assert.equal(h.context.sources.length, 0)
})

test('a stop for another reply cannot silence current playback', async () => {
  const h = setup()
  await h.player.enqueue(frame())
  h.player.flush({ runId: 'other', turnId: 't1' })
  assert.equal(h.context.sources[0].stopped, undefined)
  assert.equal(h.stopped[0].runId, 'other')
  assert.equal(h.stopped[0].playedAudioMs, 0)
})

test('duplicate chunks and audio after flush are never scheduled', async () => {
  const h = setup()
  await h.player.enqueue(frame())
  await h.player.enqueue(frame())
  h.player.flush({ runId: 'r1', turnId: 't1' })
  await h.player.enqueue(frame('late'))
  assert.equal(h.context.sources.length, 1)
})

test('audio failure is sanitized and no generated-complete event is fabricated', async () => {
  const errors = []
  const player = createMossLivePlayer({ createContext: () => { throw new Error('private driver detail') }, onError: ref => errors.push(ref) })
  await player.enqueue(frame())
  assert.deepEqual(errors, [{ runId: 'r1', turnId: 't1', code: 'audio_unavailable' }])
  await player.close()
})

test('close aborts pending initialization and cannot later restart audio', async () => {
  const h = setup()
  let resume
  h.context.resume = () => new Promise(resolve => { resume = resolve })
  const pending = h.player.enqueue(frame())
  await Promise.resolve()
  await h.player.close()
  resume()
  await pending
  await h.player.enqueue(frame('after-close'))
  assert.equal(h.context.sources.length, 0)
  assert.equal(h.context.state, 'closed')
})

test('fractional chunk progress never rounds above the protocol duration bound', async () => {
  const h = setup()
  await h.player.enqueue({ ...frame(), audio: new Uint8Array(58), durationMs: 58 / 96 })
  h.context.currentTime = 1
  h.player.flush({ runId: 'r1', turnId: 't1' })
  assert.ok(h.stopped[0].playedAudioMs <= 58 / 96)
})
