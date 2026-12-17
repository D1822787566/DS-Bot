import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MossLiveConnection } from '../src/shared/moss-live/connection.js'

const options = { botId: 'bot-a', voiceId: 'voice-a', persona: { name: 'Alpha', prompt: 'Be helpful.' } }
const event = (action, data = {}) => ({ action, data })
const media = { error: '', playback: 'client', input_audio: { format: 'pcm16', sample_rate: 16000, channels: 1 },
  output_audio: { format: 'pcm16', sample_rate: 48000, channels: 1 } }

function ready(connection, resume = false) {
  const { epoch } = connection.open({ resume })
  connection.receive(epoch, event('session_attached', { session_id: 'session-a', memory_scope: 'session', delegation: 'client' }))
  connection.receive(epoch, event('voice_changed', { name: 'voice-a' }))
  connection.receive(epoch, event('session.updated', { error: '' }))
  connection.receive(epoch, event('media.configured', media))
  assert.equal(connection.snapshot().state, 'ready')
  return epoch
}

test('configuration is acknowledged in order before accepting input', () => {
  const c = new MossLiveConnection(options)
  const { epoch, messages } = c.open()
  assert.deepEqual(messages, [{ action: 'attach_session', memory_scope: 'session', delegation: { type: 'client' } }])
  assert.throws(() => c.sendText({ id: 'early', text: 'Hello' }), /ready/)
  assert.deepEqual(c.receive(epoch, event('voice_changed', { name: 'voice-a' })), [])
  assert.deepEqual(c.receive(epoch, event('session_attached', { session_id: 'session-a', memory_scope: 'session', delegation: 'client' })),
    [{ action: 'change_voice', voice_name: 'voice-a' }])
  assert.deepEqual(c.receive(epoch, event('session_attached', { session_id: 'session-a' })), [])
  const settings = c.receive(epoch, event('voice_changed', { name: 'voice-a' }))
  assert.equal(settings[0].action, 'session.update')
  assert.deepEqual(settings[0].session.persona, options.persona)
  assert.equal(c.receive(epoch, event('session.updated', { error: '' }))[0].action, 'media.configure')
  c.receive(epoch, event('media.configured', media))
  assert.equal(c.snapshot().state, 'ready')
  assert.equal(c.snapshot().screenEnabled, false)
})

test('connection generations reject old events and do not reopen a live socket', () => {
  const c = new MossLiveConnection(options)
  const first = ready(c)
  assert.throws(() => c.open(), /disconnect/)
  c.disconnect(first)
  assert.deepEqual(c.receive(first, event('session_attached', { session_id: 'stale' })), [])
  const next = c.open({ resume: true })
  assert.notEqual(next.epoch, first)
  assert.equal(next.messages[0].session_id, 'session-a')
  assert.deepEqual(c.receive(first, event('error', { error: { code: 'old' } })), [])
  assert.equal(c.snapshot().state, 'attach')
  assert.equal(c.snapshot().botId, 'bot-a')
  assert.equal(c.snapshot().screenEnabled, false)
})

test('new sessions and failed resume are explicit choices, not automatic retries', () => {
  const c = new MossLiveConnection(options)
  assert.throws(() => c.open({ resume: true }), /session/)
  const epoch = ready(c)
  c.disconnect(epoch)
  const resuming = c.open({ resume: true })
  assert.deepEqual(c.receive(resuming.epoch, event('error', { error: { code: 'unknown_session' } })), [])
  assert.equal(c.snapshot().state, 'failed')
  assert.throws(() => c.open(), /disconnect/)
  c.disconnect(resuming.epoch)
  assert.equal(c.open().messages[0].session_id, undefined)
})

test('negotiated identity, voice, settings and audio failures close the input gate', () => {
  const cases = [
    ['session_attached', { session_id: 's', memory_scope: 'user', delegation: 'client' }, 'attach'],
    ['session_attached', { session_id: 's', memory_scope: 'session', delegation: 'server' }, 'attach'],
    ['voice_changed', { name: 'other' }, 'voice'],
    ['session.updated', { error: 'invalid configuration' }, 'session'],
    ['session.updated', {}, 'session'],
    ['media.configured', { ...media, playback: 'server' }, 'media'],
    ['media.configured', { ...media, output_audio: { format: 'opus', sample_rate: 48000, channels: 1 } }, 'media'],
    ['media.configured', { ...media, error: 'invalid media' }, 'media'],
  ]
  for (const [action, data, state] of cases) {
    const c = new MossLiveConnection(options)
    const { epoch } = c.open()
    if (state !== 'attach') c.receive(epoch, event('session_attached', { session_id: 's', memory_scope: 'session', delegation: 'client' }))
    if (state === 'session' || state === 'media') c.receive(epoch, event('voice_changed', { name: 'voice-a' }))
    if (state === 'media') c.receive(epoch, event('session.updated', { error: '' }))
    assert.deepEqual(c.receive(epoch, event(action, data)), [])
    assert.equal(c.snapshot().state, 'failed', action)
    assert.throws(() => c.sendText({ id: 'bad', text: 'Hello' }), /ready/)
  }
})

test('a text message creates exactly one response only after its matching user acknowledgement', () => {
  const c = new MossLiveConnection(options)
  const epoch = ready(c)
  const message = { id: 'typed-1', text: 'Explain limits' }
  assert.deepEqual(c.sendText(message), [{ action: 'conversation.item.create', item: {
    id: 'typed-1', type: 'message', role: 'user', content: 'Explain limits' } }])
  assert.deepEqual(c.sendText(message), [])
  assert.throws(() => c.sendText({ ...message, text: 'Changed' }), /reuse/)
  assert.deepEqual(c.receive(epoch, event('conversation.item.created', { item: { id: 'other', type: 'message', role: 'user' } })), [])
  assert.deepEqual(c.receive(epoch, event('conversation.item.created', { item: { id: 'typed-1', type: 'message', role: 'assistant' } })), [])
  const reply = c.receive(epoch, event('conversation.item.created', { item: { id: 'typed-1', type: 'message', role: 'user' } }))
  assert.equal(reply.length, 1)
  assert.equal(reply[0].action, 'response.create')
  assert.equal(reply[0].response.interrupt, true)
  assert.ok(reply[0].response.instructions.length > 0)
  assert.deepEqual(c.receive(epoch, event('conversation.item.created', { item: { id: 'typed-1', type: 'message', role: 'user' } })), [])
})

test('reconnect never replays uncertain response requests or accepts old write acknowledgements', () => {
  const c = new MossLiveConnection(options)
  const first = ready(c)
  c.sendText({ id: 'typed-before-disconnect', text: 'Hello' })
  c.disconnect(first)
  const second = ready(c, true)
  const ack = event('conversation.item.created', { item: { id: 'typed-before-disconnect', type: 'message', role: 'user' } })
  assert.deepEqual(c.receive(first, ack), [])
  assert.deepEqual(c.receive(second, ack), [])
  assert.deepEqual(c.sendText({ id: 'typed-before-disconnect', text: 'Hello' }), [])
  assert.equal(c.sendText({ id: 'typed-after-disconnect', text: 'New question' })[0].action, 'conversation.item.create')
})

test('reply cancellation never emits a task cancellation', () => {
  const c = new MossLiveConnection(options)
  const epoch = ready(c)
  c.receive(epoch, event('response.created', { run_id: 'reply-a', turn_id: 'turn-a' }))
  assert.deepEqual(c.cancelAnswer(), [{ action: 'response.cancel', run_id: 'reply-a' }])
  assert.deepEqual(c.cancelAnswer({ eventId: 'pending-reply' }), [{ action: 'response.cancel', event_id: 'pending-reply' }])
  assert.throws(() => c.cancelAnswer({ eventId: 'x', runId: 'y' }), /one/)
  c.receive(epoch, event('response.interrupted', { run_id: 'reply-a', turn_id: 'turn-a', text: '' }))
  assert.deepEqual(c.cancelAnswer(), [])
})

test('stop can withdraw a response request before its run is created', () => {
  const c = new MossLiveConnection(options)
  const epoch = ready(c)
  c.sendText({ id: 'queued', text: 'Hello' })
  const [reply] = c.receive(epoch, event('conversation.item.created', { item: { id: 'queued', type: 'message', role: 'user' } }))
  assert.deepEqual(c.cancelAnswer(), [{ action: 'response.cancel', event_id: reply.event_id }])
  c.receive(epoch, event('response.cancelled', { client_event_id: reply.event_id }))
  assert.deepEqual(c.cancelAnswer(), [])
})

test('late duplicate response creation cannot revive a terminated cancellation target', () => {
  const c = new MossLiveConnection(options)
  const epoch = ready(c)
  const created = event('response.created', { run_id: 'finished', turn_id: 'turn-finished' })
  c.receive(epoch, created)
  c.receive(epoch, event('response.ended', { run_id: 'finished', turn_id: 'turn-finished', status: 'completed' }))
  c.receive(epoch, created)
  assert.deepEqual(c.cancelAnswer(), [])
})

test('public snapshots and caller configuration cannot mutate Bot identity', () => {
  const supplied = structuredClone(options)
  const c = new MossLiveConnection(supplied)
  supplied.persona.name = 'Mutated'
  const { epoch } = c.open()
  c.receive(epoch, event('session_attached', { session_id: 's', memory_scope: 'session', delegation: 'client' }))
  const [settings] = c.receive(epoch, event('voice_changed', { name: 'voice-a' }))
  assert.equal(settings.session.persona.name, 'Alpha')
  c.snapshot().botId = 'bot-b'
  assert.equal(c.snapshot().botId, 'bot-a')
})

test('session closing and closed prevent new input and preserve unknown usage as unknown', () => {
  const c = new MossLiveConnection(options)
  const epoch = ready(c)
  c.receive(epoch, event('session.closing', { reconnect: true }))
  assert.equal(c.snapshot().state, 'closing')
  assert.throws(() => c.sendText({ id: 'late', text: 'Hello' }), /ready/)
  c.receive(epoch, event('session.closed', { session_id: 'session-a', usage: { audio_duration_ms: 123, video_duration_ms: 0, web_search_count: 0 } }))
  assert.equal(c.snapshot().state, 'closed')
  assert.equal(c.snapshot().usage.audio_duration_ms, 123)
  assert.deepEqual(c.receive(epoch, event('session.closed', { usage: { audio_duration_ms: 999 } })), [])
  assert.equal(c.snapshot().usage.audio_duration_ms, 123)
  const second = new MossLiveConnection(options)
  const secondEpoch = ready(second)
  second.disconnect(secondEpoch)
  assert.equal(second.snapshot().usage, null)
})

test('invalid local identities, message IDs and text are rejected before sending', () => {
  assert.throws(() => new MossLiveConnection({ ...options, botId: '' }), /botId/)
  assert.throws(() => new MossLiveConnection({ ...options, voiceId: '' }), /voiceId/)
  const c = new MossLiveConnection(options)
  ready(c)
  for (const id of ['item_reserved', 'spaces not allowed', '', 'x'.repeat(65)]) {
    assert.throws(() => c.sendText({ id, text: 'Hello' }), /id/)
  }
  for (const text of ['', '   ', 'x'.repeat(8001)]) assert.throws(() => c.sendText({ id: 'valid', text }), /text/)
})
