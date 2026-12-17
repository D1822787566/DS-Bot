import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MossLivePlayback } from '../src/shared/moss-live/playback.js'

const event = (action, data = {}) => ({ action, data: { run_id: 'r1', turn_id: 't1', ...data } })
const setup = () => {
  const player = new MossLivePlayback({ botId: 'bot-a', sessionId: 's1', epoch: 1 })
  player.receive(1, event('response.created', { kind: 'speech' }))
  return player
}
const chunk = (player, id = 'c1', size = 9600) => {
  player.receive(1, event('response.audio.context', { chunk_id: id }))
  return player.audio(1, new Uint8Array(size))
}
const played = (player, id = 'c1') => player.chunkPlayed(1, { runId: 'r1', turnId: 't1', chunkId: id })

test('PCM context pairs with binary data without treating generation as playback', () => {
  const p = setup()
  assert.deepEqual(chunk(p), [{ type: 'audio', runId: 'r1', turnId: 't1', chunkId: 'c1', audio: new Uint8Array(9600), durationMs: 100 }])
  assert.deepEqual(p.receive(1, event('response.audio.done')), [])
  assert.deepEqual(played(p), [
    { action: 'playback.chunk.completed', run_id: 'r1', turn_id: 't1', chunk_id: 'c1' },
    { action: 'playback.completed', run_id: 'r1', turn_id: 't1' },
  ])
  assert.deepEqual(played(p), [])
  assert.deepEqual(p.receive(1, event('response.audio.done')), [])
})

test('only the actually played queue head is acknowledged', () => {
  const p = setup()
  chunk(p, 'c1'); chunk(p, 'c2')
  assert.deepEqual(played(p, 'c2'), [])
  assert.deepEqual(played(p), [{ action: 'playback.chunk.completed', run_id: 'r1', turn_id: 't1', chunk_id: 'c1' }])
  assert.deepEqual(p.receive(1, event('response.audio.done')), [])
  assert.equal(played(p, 'c2').at(-1).action, 'playback.completed')
})

test('audio.done arriving after all chunk acknowledgements finishes once', () => {
  const p = setup()
  chunk(p)
  assert.equal(played(p).length, 1)
  assert.deepEqual(p.receive(1, event('response.audio.done')), [{ action: 'playback.completed', run_id: 'r1', turn_id: 't1' }])
})

test('server stop freezes audio and reports only unfinished head progress', () => {
  const p = setup()
  chunk(p, 'c1'); chunk(p, 'c2')
  played(p, 'c1')
  assert.deepEqual(p.receive(1, event('response.audio.stop', { reason: 'new-server-reason' })), [{ type: 'flush', runId: 'r1', turnId: 't1' }])
  assert.deepEqual(chunk(p, 'c3'), [])
  assert.deepEqual(p.stopped(1, { runId: 'r1', turnId: 't1', playedAudioMs: 30 }), [
    { action: 'playback.stopped', run_id: 'r1', turn_id: 't1', played_audio_ms: 30 },
  ])
  assert.deepEqual(played(p, 'c2'), [])
  assert.deepEqual(p.stopped(1, { runId: 'r1', turnId: 't1', playedAudioMs: 30 }), [])
})

test('zero playback still sends stopped, never playback.completed', () => {
  const p = setup()
  chunk(p)
  p.receive(1, event('response.audio.stop'))
  assert.equal(p.stopped(1, { runId: 'r1', turnId: 't1', playedAudioMs: 0 })[0].played_audio_ms, 0)
  assert.deepEqual(p.receive(1, event('response.audio.done')), [])
})

test('partial playback cannot exceed the current chunk or use invalid numbers', () => {
  for (const value of [-1, NaN, Infinity, 101]) {
    const p = setup()
    chunk(p)
    p.receive(1, event('response.audio.stop'))
    assert.throws(() => p.stopped(1, { runId: 'r1', turnId: 't1', playedAudioMs: value }), /progress/)
  }
})

test('unknown responses, orphan binary and stale connection callbacks are discarded', () => {
  const p = setup()
  assert.deepEqual(p.audio(1, new Uint8Array(10)), [])
  assert.deepEqual(p.receive(1, event('response.audio.context', { run_id: 'other', chunk_id: 'c1' })), [])
  assert.deepEqual(p.audio(1, new Uint8Array(10)), [])
  chunk(p)
  assert.deepEqual(p.reconnect(2), [{ type: 'flush', runId: 'r1', turnId: 't1' }])
  assert.deepEqual(p.receive(1, event('response.audio.context', { chunk_id: 'old' })), [])
  assert.deepEqual(p.audio(1, new Uint8Array(10)), [])
  assert.deepEqual(played(p), [])
  assert.deepEqual(p.receive(2, event('response.audio.context', { chunk_id: 'unannounced' })), [])
})

test('duplicate contexts and malformed PCM do not produce duplicate playback', () => {
  const p = setup()
  chunk(p)
  assert.deepEqual(chunk(p), [])
  p.receive(1, event('response.audio.context', { chunk_id: 'odd' }))
  assert.deepEqual(p.audio(1, new Uint8Array(3)), [{ type: 'flush', runId: 'r1', turnId: 't1' }])
  assert.deepEqual(p.audio(1, new Uint8Array(4)), [])
})

test('invalid associated audio never acknowledges the run as fully played', () => {
  const p = setup()
  chunk(p, 'broken', 3)
  assert.deepEqual(p.receive(1, event('response.audio.done')), [])
})

test('disconnect flushes and disables all callbacks until a new epoch', () => {
  const p = setup()
  chunk(p)
  assert.deepEqual(p.disconnect(1), [{ type: 'flush', runId: 'r1', turnId: 't1' }])
  assert.deepEqual(played(p), [])
  assert.deepEqual(p.receive(1, event('response.audio.done')), [])
  assert.deepEqual(p.audio(1, new Uint8Array(4)), [])
  assert.deepEqual(p.disconnect(1), [])
  p.reconnect(2)
  p.receive(2, event('response.created', { run_id: 'r2', turn_id: 't2', kind: 'speech' }))
  p.receive(2, event('response.audio.context', { run_id: 'r2', turn_id: 't2', chunk_id: 'new' }))
  assert.equal(p.audio(2, new Uint8Array(4))[0].chunkId, 'new')
})

test('same-session recovery does not replay a previously seen response', () => {
  const p = setup()
  chunk(p)
  played(p)
  p.receive(1, event('response.audio.done'))
  p.reconnect(2)
  p.receive(2, event('response.created', { kind: 'speech' }))
  p.receive(2, event('response.audio.context', { chunk_id: 'c1' }))
  assert.deepEqual(p.audio(2, new Uint8Array(9600)), [])
})

test('queue overflow fails closed and asks the adapter to flush', () => {
  const p = setup()
  assert.deepEqual(chunk(p, 'huge', 96000 * 31), [{ type: 'flush', runId: 'r1', turnId: 't1' }])
  assert.deepEqual(chunk(p, 'later'), [])
})

test('new reply cannot silently take over an unfinished playback queue', () => {
  const p = setup()
  chunk(p)
  assert.deepEqual(p.receive(1, event('response.created', { run_id: 'r2', turn_id: 't2', kind: 'speech' })), [{ type: 'flush', runId: 'r1', turnId: 't1' }])
  assert.equal(p.stopped(1, { runId: 'r1', turnId: 't1', playedAudioMs: 0 })[0].action, 'playback.stopped')
  p.receive(1, event('response.audio.context', { run_id: 'r2', turn_id: 't2', chunk_id: 'new' }))
  assert.equal(p.audio(1, new Uint8Array(4))[0].runId, 'r2')
})
