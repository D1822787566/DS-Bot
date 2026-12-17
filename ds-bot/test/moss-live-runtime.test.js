import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createMossLiveRuntime } from '../src/client/moss-live-runtime.js'

class Socket extends EventTarget {
  readyState = 1
  bufferedAmount = 0
  sent = []
  send(value) { this.sent.push(typeof value === 'string' ? JSON.parse(value) : value) }
  close() { this.readyState = 3; this.dispatchEvent(new Event('close')) }
  emit(action, data) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ action, data }) })) }
}
const setup = () => {
  const sockets = [], players = [], tasks = [], errors = [], controls = []
  const runtime = createMossLiveRuntime({
    config: { botId: 'a', voiceId: 'v' },
    openSocket: async () => { const socket = new Socket(); sockets.push(socket); return socket },
    createPlayer: callbacks => {
      const player = { callbacks, audio: [], flushed: [], closed: false, enqueue(frame) { this.audio.push(frame) }, flush(ref) { this.flushed.push(ref); callbacks.onStopped({ ...ref, playedAudioMs: 0 }) }, async close() { this.closed = true } }
      players.push(player)
      return player
    },
    onTask: effect => tasks.push(effect), onError: code => errors.push(code),
    onControl: event => controls.push(event),
  })
  return { runtime, sockets, players, tasks, errors, controls }
}
const ready = async h => {
  await h.runtime.open()
  const socket = h.sockets.at(-1)
  socket.emit('session_attached', { session_id: 's', memory_scope: 'session', delegation: 'client' })
  socket.emit('voice_changed', { name: 'v' })
  socket.emit('session.updated', { error: '' })
  socket.emit('media.configured', { error: '', playback: 'client', input_audio: { format: 'pcm16', sample_rate: 16000, channels: 1 }, output_audio: { format: 'pcm16', sample_rate: 48000, channels: 1 } })
  assert.equal(h.runtime.snapshot().state, 'ready')
  return socket
}

test('disconnect aborts an authenticated socket factory still opening', async () => {
  let signal
  const runtime = createMossLiveRuntime({ config: { botId: 'a', voiceId: 'v' },
    openSocket: options => {
      signal = options.signal
      return new Promise((resolve, reject) => options.signal?.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }))
    },
  })
  const opening = runtime.open()
  assert.ok(signal instanceof AbortSignal)
  await runtime.disconnect()
  assert.equal(signal.aborted, true)
  await opening
})

test('runtime is inert until explicit open and cannot open twice', async () => {
  const h = setup()
  assert.equal(h.sockets.length, 0)
  const socket = await ready(h)
  assert.equal(socket.sent[0].action, 'attach_session')
  await assert.rejects(h.runtime.open(), /already/)
  await h.runtime.disconnect()
  assert.equal(h.players[0].closed, true)
})

test('text is written once and only the matching receipt requests a reply', async () => {
  const h = setup()
  const socket = await ready(h)
  h.runtime.sendText({ id: 'q1', text: 'Explain.' })
  const ack = { item: { id: 'q1', type: 'message', role: 'user' } }
  socket.emit('conversation.item.created', ack)
  socket.emit('conversation.item.created', ack)
  assert.equal(socket.sent.filter(item => item.action === 'response.create').length, 1)
  await h.runtime.disconnect()
})

test('screen control is readiness-gated and scoped, and host configuration does not become conversation text', async () => {
  const h = setup()
  assert.throws(() => h.runtime.screenControl({ action: 'screen.prepare' }))
  const socket = await ready(h)
  assert.throws(() => h.runtime.screenControl({ action: 'conversation.item.create' }))
  h.runtime.screenControl({ action: 'screen.prepare' })
  assert.deepEqual(socket.sent.at(-1), { action: 'screen.prepare' })
  const event = { kind: 'screen-configured', config: { codec: 'vp8' } }
  socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(event) }))
  assert.deepEqual(h.controls, [event])
  assert.deepEqual(h.runtime.snapshot().transcripts, [])
  await h.runtime.disconnect()
})

test('host task updates are projected into the realtime task snapshot without becoming MOSS transcript text', async () => {
  const h = setup()
  const socket = await ready(h)
  socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ kind: 'task-update', task: {
    delegationId: 'd1', status: 'completed', text: 'Result is ready.', sequence: 2, deliverables: [{ fileRef: 'f1', name: 'report.md', mime: 'text/markdown', size: 12 }],
  } }) }))
  assert.deepEqual(h.runtime.snapshot().tasks, [{ delegationId: 'd1', status: 'completed', text: 'Result is ready.', sequence: 2, deliverables: [{ fileRef: 'f1', name: 'report.md', mime: 'text/markdown', size: 12 }] }])
  assert.equal(h.runtime.snapshot().transcripts.length, 0)
  assert.equal(h.controls.at(-1).kind, 'task-update')
  await h.runtime.disconnect()
})

test('microphone forwarding requires explicit enable and is off again on reconnect', async () => {
  const h = setup()
  const socket = await ready(h)
  assert.throws(() => h.runtime.sendAudio(new Uint8Array(320)), /microphone/)
  h.runtime.setMicrophone(true)
  h.runtime.sendAudio(new Uint8Array(320))
  assert.equal(socket.sent.at(-1).byteLength, 320)
  h.runtime.setMicrophone(false)
  assert.throws(() => h.runtime.sendAudio(new Uint8Array(320)), /microphone/)
  await h.runtime.disconnect()
  await h.runtime.open({ resume: true })
  assert.equal(h.runtime.snapshot().microphoneEnabled, false)
  assert.equal(h.sockets[1].sent[0].session_id, 's')
  await h.runtime.disconnect()
})

test('binary playback acknowledges only callbacks, not audio generation', async () => {
  const h = setup()
  const socket = await ready(h)
  const ref = { run_id: 'r', turn_id: 't' }
  socket.emit('response.created', { ...ref, kind: 'speech' })
  socket.emit('output.transcript.done', { ...ref, text: 'Hello.' })
  socket.emit('response.audio.context', { ...ref, chunk_id: 'c' })
  socket.dispatchEvent(new MessageEvent('message', { data: new Uint8Array(9600).buffer }))
  socket.emit('response.audio.done', ref)
  assert.equal(h.players[0].audio.length, 1)
  assert.equal(socket.sent.some(item => item.action === 'playback.completed'), false)
  h.players[0].callbacks.onChunkPlayed({ runId: 'r', turnId: 't', chunkId: 'c' })
  assert.equal(socket.sent.at(-1).action, 'playback.completed')
  assert.equal(h.runtime.snapshot().transcripts[0].text, 'Hello.')
  await h.runtime.disconnect()
})

test('stop flushes through the actual player and does not cancel tasks', async () => {
  const h = setup()
  const socket = await ready(h)
  socket.emit('response.created', { run_id: 'r', turn_id: 't', kind: 'speech' })
  socket.emit('session.delegation.created', { delegation: { id: 'd', type: 'delegation', target: 'client' }, objective: 'Research.', context: [], owner_turn_id: 't', purpose: 'task' })
  h.runtime.stopAnswer()
  assert.equal(h.players[0].flushed[0].runId, 'r')
  assert.equal(socket.sent.some(item => item.action === 'playback.stopped'), true)
  assert.deepEqual(h.tasks.map(item => item.type), ['dispatch'])
  assert.equal(h.runtime.snapshot().delegations[0].cancelled, false)
  await h.runtime.disconnect()
})

test('disconnect and stale socket/device callbacks cannot affect the next connection', async () => {
  const h = setup()
  const old = await ready(h)
  await h.runtime.disconnect()
  await h.runtime.open({ resume: true })
  old.emit('error', { message: 'late private failure' })
  h.players[0].callbacks.onError({ code: 'audio_unavailable' })
  assert.equal(h.runtime.snapshot().state, 'attach')
  assert.deepEqual(h.errors, [])
  await h.runtime.disconnect()
})

test('malformed frames and output backpressure fail closed with fixed errors', async () => {
  for (const bad of ['bad json', 'backpressure']) {
    const h = setup()
    const socket = await ready(h)
    if (bad === 'bad json') socket.dispatchEvent(new MessageEvent('message', { data: '{private-malformed' }))
    else { socket.bufferedAmount = 3 * 1024 * 1024; h.runtime.sendText({ id: 'q1', text: 'Hello' }) }
    assert.equal(socket.readyState, 3)
    assert.equal(h.errors.length, 1)
    assert.equal(JSON.stringify(h.errors).includes('private'), false)
    await h.runtime.disconnect()
  }
})

test('explicit hangup waits for final usage and sends session.close once', async () => {
  const h = setup()
  const socket = await ready(h)
  const ending = h.runtime.end()
  assert.equal(socket.sent.at(-1).action, 'session.close')
  assert.throws(() => h.runtime.sendText({ id: 'late', text: 'not allowed' }), /closing/)
  socket.emit('session.closed', { session_id: 's', usage: { audio_duration_ms: 1000, video_duration_ms: 0, web_search_count: 0 } })
  const outcome = await ending
  assert.equal(outcome.usage.audio_duration_ms, 1000)
  assert.equal(socket.sent.filter(item => item.action === 'session.close').length, 1)
  assert.equal(h.players[0].closed, true)
})

test('caller configuration mutations cannot redirect the authenticated transport binding', async () => {
  const config = { botId: 'a', voiceId: 'v' }
  const bindings = []
  const runtime = createMossLiveRuntime({ config, openSocket: async binding => { bindings.push(binding); return new Socket() } })
  config.botId = 'other-private-bot'
  await runtime.open()
  assert.equal(bindings[0].botId, 'a')
  await runtime.disconnect()
})

test('disconnect remains safe when a supplied audio device close fails', async () => {
  const errors = []
  const runtime = createMossLiveRuntime({ config: { botId: 'a', voiceId: 'v' }, openSocket: async () => new Socket(), createPlayer: () => ({ async close() { throw new Error('private-device-error') } }), onError: code => errors.push(code) })
  await runtime.open()
  await assert.doesNotReject(runtime.disconnect())
  assert.equal(JSON.stringify(errors).includes('private'), false)
})

test('an old slow device close cannot resolve a newer call ending promise', async () => {
  const h = setup()
  const oldSocket = await ready(h)
  let finishOldClose
  h.players[0].close = () => new Promise(resolve => { finishOldClose = resolve })
  oldSocket.dispatchEvent(new MessageEvent('message', { data: 'invalid' }))
  const nextSocket = await ready(h)
  let settled = false
  const ending = h.runtime.end().then(value => { settled = true; return value })
  finishOldClose()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(settled, false)
  nextSocket.emit('session.closed', { session_id: 's', usage: { audio_duration_ms: 2, video_duration_ms: 0, web_search_count: 0 } })
  assert.equal((await ending).usage.audio_duration_ms, 2)
})
