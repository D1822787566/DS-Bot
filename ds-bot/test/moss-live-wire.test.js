import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { test } from 'node:test'
import WebSocket, { WebSocketServer } from 'ws'
import { MossLiveSession } from '../src/shared/moss-live/session.js'

// This peer is an isolated protocol fixture, not a MOSS service or an audio
// device. Only loopback and generated silent PCM are used; no keys are read.
test('loopback WebSocket replays the documented wire flow with duplicate receipts and interruption', { timeout: 10000 }, async (t) => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  const sockets = new Set()
  t.after(async () => {
    for (const socket of sockets) socket.terminate()
    await new Promise(resolve => server.close(resolve))
  })
  await once(server, 'listening')
  const connected = once(server, 'connection')
  const client = new WebSocket(`ws://127.0.0.1:${server.address().port}`)
  sockets.add(client)
  const [peer] = await connected
  sockets.add(peer)
  const clientOpen = client.readyState === WebSocket.OPEN ? Promise.resolve() : once(client, 'open')
  const received = []
  const effects = []
  const signal = new EventEmitter()
  const live = new MossLiveSession({ botId: 'mock-bot', voiceId: 'mock-voice', instructions: 'Mock protocol verification.' })
  let epoch
  const send = value => peer.send(JSON.stringify(value))
  const wire = (action, data) => send({ action, data })
  const deliver = output => {
    for (const message of output.messages) client.send(JSON.stringify(message))
    effects.push(output)
    signal.emit('changed')
  }
  const waitFor = async predicate => {
    while (!predicate()) await once(signal, 'changed', { signal: AbortSignal.timeout(5000) })
  }
  client.on('message', (data, binary) => {
    deliver(binary ? live.audio(epoch, new Uint8Array(data)) : live.receive(epoch, JSON.parse(data.toString())))
  })
  peer.on('message', data => {
    const message = JSON.parse(data.toString())
    received.push(message)
    if (message.action === 'attach_session') wire('session_attached', { session_id: 'mock-session', memory_scope: 'session', delegation: 'client' })
    if (message.action === 'change_voice') wire('voice_changed', { name: 'mock-voice' })
    if (message.action === 'session.update') wire('session.updated', { error: '' })
    if (message.action === 'media.configure') wire('media.configured', { error: '', playback: 'client', input_audio: { format: 'pcm16', sample_rate: 16000, channels: 1 }, output_audio: { format: 'pcm16', sample_rate: 48000, channels: 1 } })
    if (message.action === 'conversation.item.create') {
      wire('conversation.item.created', { item: message.item })
      wire('conversation.item.created', { item: message.item })
    }
    signal.emit('changed')
  })
  await clientOpen
  const opened = live.open()
  epoch = opened.epoch
  deliver({ messages: opened.messages, audio: [], tasks: [] })
  await waitFor(() => live.snapshot().state === 'ready')
  deliver(live.sendText({ id: 'mock-question', text: 'Use a diagram.' }))
  await waitFor(() => received.some(item => item.action === 'response.create'))
  const ref = { run_id: 'mock-run', turn_id: 'mock-turn' }
  wire('response.created', { ...ref, kind: 'speech' })
  wire('output.transcript.done', { ...ref, text: 'A generated but unheard answer.' })
  wire('response.audio.context', { ...ref, chunk_id: 'mock-chunk' })
  peer.send(new Uint8Array(9600))
  wire('response.audio.done', ref)
  await waitFor(() => effects.some(item => item.audio.some(audio => audio.type === 'audio')))
  assert.equal(received.filter(item => item.action === 'response.create').length, 1)
  assert.equal(received.some(item => item.action === 'playback.completed'), false)
  assert.equal(live.snapshot().transcripts[0].text, '')
  wire('session.delegation.created', { delegation: { id: 'mock-delegation', type: 'delegation', target: 'client' }, objective: 'Prepare a diagram.', context: [], owner_turn_id: 'mock-turn', purpose: 'task' })
  wire('session.delegation.created', { delegation: { id: 'mock-delegation', type: 'delegation', target: 'client' }, objective: 'Prepare a diagram.', context: [], owner_turn_id: 'mock-turn', purpose: 'task' })
  await waitFor(() => live.snapshot().delegations.length === 1)
  deliver(live.cancelAnswer({ runId: 'mock-run' }))
  deliver(live.stopped(epoch, { runId: 'mock-run', turnId: 'mock-turn', playedAudioMs: 0 }))
  wire('response.audio.stop', ref)
  wire('response.interrupted', { ...ref, text: '' })
  wire('output.transcript.done', { ...ref, text: 'Late full answer.' })
  await waitFor(() => live.snapshot().transcripts[0].interrupted)
  await waitFor(() => received.some(item => item.action === 'playback.stopped'))
  assert.equal(effects.flatMap(item => item.tasks).filter(item => item.type === 'dispatch').length, 1)
  assert.equal(live.snapshot().delegations[0].cancelled, false)
  assert.equal(live.snapshot().transcripts[0].text, '')
  assert.equal(received.find(item => item.action === 'playback.stopped').played_audio_ms, 0)
  assert.equal(received.some(item => item.action === 'session.delegation.cancel'), false)
  deliver(live.disconnect(epoch))
})
