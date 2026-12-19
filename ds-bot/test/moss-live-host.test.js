import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { WebSocket, WebSocketServer } from 'ws'
import { test } from 'node:test'
import { install } from '../src/host/moss-live.js'
import { createMossLiveTransport } from '../src/shared/moss-live/transport.js'
import { MOSS_LIVE_TOOLS } from '../src/host/moss-live-tools.js'

const config = { botId: 'bot', voiceId: 'voice', persona: { name: 'Tutor' }, instructions: 'Explain clearly.', replyLanguage: 'zh' }
const tick = async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve() }

class Wire extends EventTarget {
  readyState = 1
  bufferedAmount = 0
  sent = []
  send(value) { this.sent.push(value) }
  receive(value) {
    const event = new Event('message')
    event.data = typeof value === 'object' && !(value instanceof Uint8Array) ? JSON.stringify(value) : value
    this.dispatchEvent(event)
  }
  close() { this.readyState = 3; this.dispatchEvent(new Event('close')) }
  terminate() { this.close() }
}

const fixture = (t, options = {}) => {
  let route
  const disposers = []
  const abort = new AbortController()
  const peer = { id: 'owner-browser', principal: { kind: 'owner' }, signal: abort.signal }
  let upstream = new Wire()
  const opened = []
  const keyCalls = []
  const callbacks = [], adopted = []
  const histories = []
  const webServer = { host: '127.0.0.1', registerUpgrade(value) { route = value; return () => { route = undefined } } }
  const connection = { browserPeer: peer, allowsRemoteAuthorities: false,
    admitConnection: () => ({ peer, release: async () => {} }) }
  const credentials = {
    async describe(ref) { keyCalls.push(['describe', ref]); return { configured: options.credentialConfigured !== false } },
    async resolve(ref) { keyCalls.push(['resolve', ref]); return { value: 'mock-key-not-real' } },
  }
  const rt = {
    state: { bots: { bot: { id: 'bot', sessionId: 'chat' }, other: { id: 'other', sessionId: 'other-chat' } } },
    chatOwners: new Map([['chat', 'bot'], ['other-chat', 'other']]),
    ctx: { get: name => ({ webServer, connection, credentials })[name], effect(fn) { const dispose = fn(); disposers.push(dispose) } },
    async load() {}, async loadSecrets() {}, secretValue: options.secretValue ?? (() => undefined), async refresh() {}, readOnly: () => undefined,
    botOf(id) { return this.state.bots[id] },
    chatOf(id) { return this.state.bots[id]?.sessionId },
    mossLiveConfig: id => ({ ...config, botId: id }),
    openMossLiveHistory(binding) {
      const observed = { binding, events: [], callId: binding.callId ?? `call-${histories.length}`, closed: false }
      histories.push(observed)
      return { callId: observed.callId,
        server: event => { observed.events.push(['server', event]); return true },
        audio: bytes => { observed.events.push(['audio', [...bytes]]); return true },
        client: event => { observed.events.push(['client', event]); return true },
        close: async () => { observed.closed = true },
      }
    },
    onSaved(fn) { callbacks.push(fn); return () => {} },
    onAdopted(fn) { callbacks.push(fn); adopted.push(fn); return () => {} },
    onSessionReleased(fn) { callbacks.push(fn); return () => {} },
    publishFeed() { assert.fail('live traffic must not enter the shared feed') },
    publishLocalFeed() { assert.fail('live traffic must not enter the replay feed') },
  }
  class Server {
    constructor(value) { assert.equal(value.noServer, true); assert.ok(value.maxPayload > 0) }
    handleUpgrade(request, _socket, _head, done) { done(request.wire) }
    close() {}
  }
  install(rt, { WebSocketServer: Server, createTransport: value => value,
    openUpstream: async (url, init) => { opened.push({ url, init }); if (upstream.readyState === 3) upstream = new Wire(); return upstream }, ...options })
  t.after(async () => { for (const dispose of disposers.reverse()) await dispose?.() })
  return { rt, webServer, connection, credentials, peer, abort, histories, get route() { return route }, get upstream() { return upstream }, opened, keyCalls,
    adopt: () => { for (const callback of adopted) callback() },
    invalidate: async () => { for (const callback of callbacks) callback('chat'); await tick() },
    async connect(bind = { kind: 'bind', botId: 'bot', sessionId: null }) {
      const wire = new Wire()
      const tcp = { output: '', write(value) { this.output += value }, end(value = '') { this.output += value }, destroy() { this.destroyed = true } }
      if (route) await route.handler({ wire }, tcp, Buffer.alloc(0))
      if (bind !== null && !tcp.destroyed) wire.receive(bind)
      await tick()
      return { wire, tcp }
    },
  }
}

const jsonSent = wire => wire.sent.filter(value => typeof value === 'string').map(value => JSON.parse(value))
const sendStartup = async (f, wire) => {
  wire.receive({ action: 'attach_session', memory_scope: 'user', delegation: { type: 'server' }, session_id: 'forged' })
  await tick()
  f.upstream.receive({ action: 'session_attached', data: { session_id: 'moss-session', memory_scope: 'session', delegation: 'client' } })
  wire.receive({ action: 'change_voice', voice_name: 'forged' })
  f.upstream.receive({ action: 'voice_changed', data: { name: 'voice' } })
  wire.receive({ action: 'session.update', session: { tools: [{ type: 'function', name: 'evil' }], instructions: 'forged' } })
  f.upstream.receive({ action: 'session.updated', data: { error: '' } })
  wire.receive({ action: 'media.configure', video: { enabled: true }, playback: 'server' })
  f.upstream.receive({ action: 'media.configured', data: { error: '', playback: 'client', input_audio: { format: 'pcm16', sample_rate: 16000, channels: 1 }, output_audio: { format: 'pcm16', sample_rate: 48000, channels: 1 } } })
  await tick()
}

const taskEvent = (delegationId = 'work', objective = 'Use mock data.') => ({ action: 'session.delegation.created', data: {
  delegation: { id: delegationId, type: 'delegation', target: 'client' }, objective, context: [], owner_turn_id: 'turn', purpose: 'task',
} })
const fakeRuns = f => {
  const starts = [], stops = [], rows = new Map(), listeners = new Map()
  f.rt.mossLiveRuns = {
    async start(args) { starts.push(args); const run = { runId: `task-${starts.length}`, status: 'running' }; rows.set(run.runId, run); return { run } },
    get: ({ runId }) => rows.get(runId),
    subscribe({ runId, onEvent }) { listeners.set(runId, onEvent); return () => listeners.delete(runId) },
    async cancel(reference) { stops.push(reference); return { ok: true } },
  }
  return { starts, stops, listeners, rows,
    update(status, text = '') { const run = rows.get('task-1'); run.status = status; run.output = { text }; listeners.get(run.runId)?.({ event: status === 'waiting_human' ? 'human.required' : `run.${status}` }) },
  }
}

test('host binds fresh task work to the actual MOSS session, completes through commentary and never trusts renderer task IDs', async t => {
  const f = fixture(t), tasks = fakeRuns(f), { wire } = await f.connect(); await sendStartup(f, wire)
  f.upstream.receive(taskEvent()); f.upstream.receive(taskEvent()); await tick()
  assert.equal(tasks.starts.length, 1)
  assert.equal(tasks.starts[0].idempotencyKey, 'mlm:bot:moss-session:work')
  const progress = jsonSent(f.upstream).at(-1)
  assert.equal(progress.action, 'session.thinking.append'); assert.equal(progress.status, 'in_progress')
  tasks.update('waiting_human'); await tick()
  assert.equal(jsonSent(f.upstream).at(-1).action, 'session.commentary.append')
  assert.equal(jsonSent(f.upstream).at(-1).status, 'in_progress')
  tasks.update('completed', 'Actual mock result.'); await tick()
  assert.equal(jsonSent(f.upstream).at(-1).status, 'completed')
  assert.equal(jsonSent(f.upstream).at(-1).content, 'Actual mock result.')
  wire.receive({ action: 'task.cancel', runId: 'task-1' })
  assert.equal(wire.readyState, 3); assert.equal(tasks.stops.length, 0)
  assert.equal(tasks.listeners.size, 0)
})

test('owned host resume keeps task tombstones, subscriptions and unacknowledged final results without redispatch', async t => {
  const f = fixture(t), tasks = fakeRuns(f), first = await f.connect(); await sendStartup(f, first.wire)
  f.upstream.receive(taskEvent()); await tick()
  const old = f.upstream
  first.wire.close(); await tick()
  assert.equal(tasks.stops.length, 0); assert.equal(tasks.listeners.size, 1)
  tasks.update('completed', 'Completed offline.'); await tick()
  const second = await f.connect({ kind: 'bind', botId: 'bot', sessionId: 'moss-session' }); await sendStartup(f, second.wire)
  f.upstream.receive(taskEvent()); await tick()
  assert.equal(tasks.starts.length, 1)
  assert.equal(jsonSent(f.upstream).at(-1).content, 'Completed offline.')
  assert.equal(jsonSent(old).some(event => event.content === 'Completed offline.'), false)
  f.upstream.receive({ action: 'session.delegation.cancelled', data: { delegation_id: 'late' } })
  second.wire.close(); await tick()
  const third = await f.connect({ kind: 'bind', botId: 'bot', sessionId: 'moss-session' }); await sendStartup(f, third.wire)
  f.upstream.receive(taskEvent('late')); await tick()
  assert.equal(tasks.starts.length, 1)
  f.upstream.receive({ action: 'session.closed', data: { session_id: 'moss-session' } }); third.wire.close(); await tick()
  assert.equal(tasks.listeners.size, 0)
})

test('a network error preserves the owned task resource for authenticated reconnect without stopping work', async t => {
  const f = fixture(t), tasks = fakeRuns(f), first = await f.connect(); await sendStartup(f, first.wire)
  f.upstream.receive(taskEvent()); await tick()
  f.upstream.dispatchEvent(new Event('error')); await tick()
  assert.equal(tasks.listeners.size, 1)
  assert.equal(tasks.stops.length, 0)
  const second = await f.connect({ kind: 'bind', botId: 'bot', sessionId: 'moss-session' }); await sendStartup(f, second.wire)
  f.upstream.receive(taskEvent()); await tick()
  assert.equal(tasks.starts.length, 1)
})

test('host dispatch failure is reported, and detached resources expire after the owned resume deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const f = fixture(t), tasks = fakeRuns(f), { wire } = await f.connect(); await sendStartup(f, wire)
  f.rt.mossLiveRuns.start = async () => { throw new Error('PRIVATE_RAW_FAILURE') }
  f.upstream.receive(taskEvent()); await tick()
  const result = jsonSent(f.upstream).at(-1)
  assert.equal(result.action, 'session.commentary.append'); assert.equal(result.status, 'failed')
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_RAW_FAILURE/)
  wire.close(); await tick(); t.mock.timers.tick(10 * 60_000)
  const expired = await f.connect({ kind: 'bind', botId: 'bot', sessionId: 'moss-session' })
  assert.equal(expired.wire.readyState, 3)
  assert.equal(tasks.listeners.size, 0)
})

test('owner adoption revokes detached task subscriptions even when Bot and chat IDs stay equal', async t => {
  const f = fixture(t), tasks = fakeRuns(f), { wire } = await f.connect(); await sendStartup(f, wire)
  f.upstream.receive(taskEvent()); await tick()
  wire.close(); await tick(); assert.equal(tasks.listeners.size, 1)
  f.adopt(); assert.equal(tasks.listeners.size, 0)
  const next = await f.connect({ kind: 'bind', botId: 'bot', sessionId: 'moss-session' })
  assert.equal(next.wire.readyState, 3)
  assert.equal(tasks.stops.length, 0)
})

test('late task acknowledgements during hangup do not cut off the final usage receipt or start new work', async t => {
  const f = fixture(t), tasks = fakeRuns(f), { wire } = await f.connect(); await sendStartup(f, wire)
  f.upstream.receive(taskEvent()); await tick()
  const progress = jsonSent(f.upstream).at(-1)
  wire.receive({ action: 'session.close' })
  f.upstream.receive({ action: 'session.thinking.appended', data: { client_event_id: progress.event_id } })
  f.upstream.receive(taskEvent('too-late'))
  f.upstream.receive({ action: 'session.closed', data: { session_id: 'moss-session', usage: { audio_duration_ms: 1, video_duration_ms: 0, web_search_count: 0 } } })
  assert.equal(jsonSent(wire).at(-1).action, 'session.closed')
  assert.equal(tasks.starts.length, 1)
})

test('history observes only authenticated projected events and survives owned reconnect with the same call', async t => {
  const f = fixture(t)
  const { wire } = await f.connect()
  assert.equal(f.histories.length, 1)
  assert.deepEqual(f.histories[0].binding.config, config)
  await sendStartup(f, wire)
  wire.receive({ action: 'conversation.item.create', item: { id: 'text-history', type: 'message', role: 'user', content: 'Hello', source: 'forged' } })
  const observed = f.histories[0].events.find(([kind, event]) => kind === 'client' && event.action === 'conversation.item.create')[1]
  assert.deepEqual(observed.item, { id: 'text-history', type: 'message', role: 'user', content: 'Hello' })
  f.upstream.receive({ action: 'input.transcript.done', data: { turn: 1, text: 'Trusted upstream transcript' } })
  assert.equal(f.histories[0].events.at(-1)[1].data.text, 'Trusted upstream transcript')
  wire.close()
  await tick()
  assert.equal(f.histories[0].closed, true)
  const next = await f.connect({ kind: 'bind', botId: 'bot', sessionId: 'moss-session' })
  assert.equal(next.wire.readyState, 1)
  assert.equal(f.histories[1].callId, f.histories[0].callId)
})

test('history failure revokes the live lease rather than continuing an unrecorded call', async t => {
  const f = fixture(t)
  f.rt.openMossLiveHistory = () => ({ callId: 'call', server: () => false, close: async () => {} })
  const { wire } = await f.connect()
  wire.receive({ action: 'attach_session' })
  f.upstream.receive({ action: 'session_attached', data: { session_id: 'moss-session', memory_scope: 'session', delegation: 'client' } })
  assert.equal(wire.readyState, 3)
  assert.equal(f.upstream.readyState, 3)
})

test('scoped memory reads run only on authenticated upstream tool events, not renderer tool output', async t => {
  const f = fixture(t), reads = []
  f.rt.mossLiveReadMemory = async (botId, options) => { reads.push([botId, options.query]); return { entries: [{ text: 'Likes examples' }] } }
  const { wire } = await f.connect(); await sendStartup(f, wire)
  f.upstream.receive({ action: 'response.function_call_arguments.done', data: { call_id: 'memory-read', name: 'dsbot_read_memory', arguments: '{"query":"teaching"}' } })
  await tick()
  assert.deepEqual(reads, [['bot', 'teaching']])
  const result = jsonSent(f.upstream).at(-1)
  assert.equal(result.item.type, 'function_call_output')
  assert.match(result.item.output, /Likes examples/)
  f.upstream.receive({ action: 'conversation.item.created', data: { item: { type: 'function_call_output', call_id: 'memory-read', id: 'output' } } })
  assert.deepEqual(jsonSent(f.upstream).at(-1).response.call_ids, ['memory-read'])
})

test('device timezone is validated and reported without expanding into location access', async t => {
  const f = fixture(t)
  const { wire } = await f.connect({ kind: 'bind', botId: 'bot', sessionId: null, timeZone: 'America/Tijuana' })
  await sendStartup(f, wire)
  assert.deepEqual(jsonSent(f.upstream).at(-1), { action: 'client_context.update', context: { time_zone: 'America/Tijuana' } })
  assert.equal(f.histories[0].binding.timeZone, 'America/Tijuana')
  wire.close()
  const invalid = await f.connect({ kind: 'bind', botId: 'bot', sessionId: null, timeZone: 'Unknown/Invented' })
  assert.equal(invalid.wire.readyState, 3)
})

test('screen packets are negotiated and explicitly enabled, while tagged microphone preserves PCM and close revokes billing', async t => {
  const f = fixture(t), { wire } = await f.connect(); await sendStartup(f, wire)
  wire.receive({ action: 'screen.prepare' })
  assert.equal(jsonSent(f.upstream).at(-2).action, 'media.mode')
  const config = { codec: 'vp8', fps: 5, bitrate_kbps: 450, max_long_side: 960, keyframe_interval_ms: 2000 }
  f.upstream.receive({ action: 'media.configured', data: { error: '', playback: 'client', input_audio: { format: 'pcm16', sample_rate: 16000, channels: 1 }, output_audio: { format: 'pcm16', sample_rate: 48000, channels: 1 }, video: { stream: config } } })
  assert.deepEqual(jsonSent(wire).at(-1), { kind: 'screen-configured', config })
  wire.receive({ action: 'screen.state', enabled: true })
  wire.receive({ action: 'screen.frame', captureSamples: 0, keyFrame: true, data: 'AQID' })
  assert.equal(f.upstream.sent.at(-1)[0], 6)
  wire.receive({ action: 'mic_state', enabled: true }); wire.receive(new Uint8Array([1, 2]))
  assert.deepEqual([...f.upstream.sent.at(-1)], [0, 1, 2])
  const before = f.upstream.sent.length
  wire.receive({ action: 'session.close' })
  assert.deepEqual(jsonSent(f.upstream).findLast(event => event.action === 'video.state'), { action: 'video.state', source: 'screen', enabled: false, audio: false })
  assert.ok(f.upstream.sent.length > before)
  wire.close()
})

test('disconnecting a sharing socket closes once without recursively revoking its own screen relay', async t => {
  const f = fixture(t), { wire } = await f.connect(); await sendStartup(f, wire)
  wire.receive({ action: 'screen.prepare' })
  f.upstream.receive({ action: 'media.configured', data: { error: '', playback: 'client', input_audio: { format: 'pcm16', sample_rate: 16000, channels: 1 }, output_audio: { format: 'pcm16', sample_rate: 48000, channels: 1 }, video: { stream: { codec: 'vp8', fps: 5, bitrate_kbps: 450, max_long_side: 960, keyframe_interval_ms: 2000 } } } })
  wire.receive({ action: 'screen.state', enabled: true })
  f.upstream.bufferedAmount = Infinity
  const before = wire.sent.length
  assert.doesNotThrow(() => wire.close())
  assert.equal(f.upstream.readyState, 3)
  assert.ok(wire.sent.length - before <= 1, 'screen teardown must not recursively report an upstream failure')
})

test('host status describes a key without resolving it; the live route is exact and scoped', async t => {
  const f = fixture(t)
  assert.deepEqual(await f.rt.mossLiveStatus(), { available: true, configured: true })
  assert.deepEqual(f.keyCalls, [['describe', 'MOSS_API_KEY']])
})

test('host accepts the dedicated MOSS key from the DS Bot host vault when DSH credentials are empty', async t => {
  const f = fixture(t, { credentialConfigured: false, secretValue: name => name === 'MOSS_API_KEY' ? 'mock-vault-key-not-real' : undefined })
  assert.deepEqual(await f.rt.mossLiveStatus(), { available: true, configured: true })
  const { wire } = await f.connect()
  assert.equal(wire.readyState, 1)
  assert.equal(f.keyCalls.some(call => call[0] === 'resolve'), false)
  assert.equal(f.opened[0].init.headers.authorization, 'Bearer mock-vault-key-not-real')
})

for (const denied of ['api-peer', 'non-owner', 'aborted', 'remote-bind', 'remote-authority', 'missing-admission']) {
  test(`host refuses ${denied} before credentials or upstream access`, async t => {
    const f = fixture(t)
    if (denied === 'api-peer') f.connection.admitConnection = () => ({ peer: { ...f.peer, id: 'api' }, release: async () => {} })
    if (denied === 'non-owner') f.peer.principal = { kind: 'model' }
    if (denied === 'aborted') f.abort.abort()
    if (denied === 'remote-bind') f.webServer.host = '192.168.1.2'
    if (denied === 'remote-authority') f.connection.allowsRemoteAuthorities = true
    if (denied === 'missing-admission') delete f.connection.admitConnection
    const { tcp } = await f.connect()
    assert.equal(tcp.destroyed, true)
    assert.equal(f.opened.length, 0)
    assert.equal(f.keyCalls.length, 0)
  })
}

test('host binds one current own-chat and resolves only its dedicated credential on connect', async t => {
  const f = fixture(t)
  const { wire } = await f.connect()
  assert.deepEqual(jsonSent(wire), [{ kind: 'bound', config }])
  assert.equal(f.opened[0].url, 'wss://api.mosi.cn/v1/realtime?model=moss-live-1.1')
  assert.equal(f.opened[0].init.headers.authorization, 'Bearer mock-key-not-real')
  assert.deepEqual(f.keyCalls, [['describe', 'MOSS_API_KEY'], ['resolve', 'MOSS_API_KEY']])
  const second = await f.connect()
  assert.equal(second.tcp.destroyed, true)
  assert.equal(f.opened.length, 1)
})

test('a replacement owner browser Peer cannot leave an old lease authorized', async t => {
  const f = fixture(t)
  const { wire } = await f.connect()
  await sendStartup(f, wire)
  f.connection.browserPeer = { ...f.peer, id: 'replacement-browser' }
  const before = f.upstream.sent.length
  wire.receive({ action: 'mic_state', enabled: true })
  assert.equal(wire.readyState, 3)
  assert.equal(f.upstream.sent.length, before)
})

for (const bind of [{ kind: 'bind', botId: 'missing', sessionId: null }, { kind: 'bind', botId: 'bot', sessionId: 'unowned-session' }, { kind: 'bind', botId: 'bot', sessionId: null, endpoint: 'wss://evil.test', key: 'forged' }]) {
  test(`host rejects an invalid or caller-expanded binding ${JSON.stringify(bind)}`, async t => {
    const f = fixture(t)
    const { wire } = await f.connect(bind)
    assert.equal(wire.readyState, 3)
    assert.equal(f.opened.length, 0)
  })
}

test('host projects startup configuration and gates PCM on configured explicit microphone state', async t => {
  const f = fixture(t)
  const { wire } = await f.connect()
  await sendStartup(f, wire)
  assert.deepEqual(jsonSent(f.upstream), [
    { action: 'attach_session', memory_scope: 'session', delegation: { type: 'client' } },
    { action: 'change_voice', voice_name: 'voice' },
    { action: 'session.update', session: { persona: config.persona, instructions: config.instructions, reply_language: 'zh', tools: MOSS_LIVE_TOOLS } },
    { action: 'media.configure', profile: 'standard', playback: 'client', input_audio: { format: 'pcm16' }, output_audio: { format: 'pcm16', sample_rate: 48000 } },
  ])
  wire.receive({ action: 'mic_state', enabled: true })
  wire.receive(new Uint8Array([1, 2]))
  assert.deepEqual(f.upstream.sent.at(-1), new Uint8Array([1, 2]))
  wire.receive({ action: 'mic_state', enabled: false })
  wire.receive(new Uint8Array([3, 4]))
  assert.equal(wire.readyState, 3)
  assert.equal(f.upstream.readyState, 3)
})

for (const action of ['session.files.attach', 'video.state', 'media.mode', 'task.cancel', 'unknown']) {
  test(`host refuses unimplemented renderer action ${action}`, async t => {
    const f = fixture(t)
    const { wire } = await f.connect()
    await sendStartup(f, wire)
    wire.receive({ action })
    assert.equal(wire.readyState, 3)
    assert.equal(f.upstream.readyState, 3)
  })
}

test('host sends only text messages and correlated response requests, preserving frame order', async t => {
  const f = fixture(t)
  const { wire } = await f.connect()
  await sendStartup(f, wire)
  wire.receive({ action: 'conversation.item.create', item: { id: 'text-1', type: 'message', role: 'user', content: 'Hello' } })
  f.upstream.receive({ action: 'conversation.item.created', data: { item: { id: 'text-1', type: 'message', role: 'user' } } })
  wire.receive({ action: 'response.create', event_id: 'reply-text-1', response: { instructions: 'forged', tools: ['evil'] } })
  assert.deepEqual(jsonSent(f.upstream).at(-1), { action: 'response.create', event_id: 'reply-text-1', response: { instructions: 'Respond to the user message with ID text-1.', interrupt: true } })
  f.upstream.receive({ action: 'response.audio.context', data: { run_id: 'run', turn_id: 'turn', chunk_id: 'chunk' } })
  f.upstream.receive(new Uint8Array([1, 2]))
  assert.equal(JSON.parse(wire.sent.at(-2)).action, 'response.audio.context')
  assert.deepEqual(wire.sent.at(-1), new Uint8Array([1, 2]))
})

for (const reason of ['peer', 'read-only', 'delete', 'session']) {
  test(`host tears down both sockets on ${reason} invalidation`, async t => {
    const f = fixture(t)
    const { wire } = await f.connect()
    if (reason === 'peer') f.abort.abort()
    if (reason === 'read-only') f.rt.readOnly = () => 'Lock lost'
    if (reason === 'delete') delete f.rt.state.bots.bot
    if (reason === 'session') f.rt.state.bots.bot.sessionId = 'new-chat'
    await f.invalidate()
    assert.equal(wire.readyState, 3)
    assert.equal(f.upstream.readyState, 3)
  })
}

test('host rejects upstream errors with fixed text, never the key or upstream body', async t => {
  const f = fixture(t, { openUpstream: async () => { throw new Error('mock-key-not-real body private') } })
  const { wire } = await f.connect()
  assert.equal(wire.readyState, 3)
  assert.equal(wire.sent.join('').includes('mock-key-not-real'), false)
  assert.equal(wire.sent.join('').includes('private'), false)
})

test('host resumes only its own last disconnected session for the same Bot and chat', async t => {
  const f = fixture(t)
  const first = await f.connect()
  await sendStartup(f, first.wire)
  first.wire.close()
  const second = await f.connect({ kind: 'bind', botId: 'bot', sessionId: 'moss-session' })
  assert.equal(second.wire.readyState, 1)
  second.wire.receive({ action: 'attach_session', session_id: 'other-session', memory_scope: 'user' })
  assert.deepEqual(jsonSent(f.upstream)[0], { action: 'attach_session', memory_scope: 'session', delegation: { type: 'client' }, session_id: 'moss-session' })
})

test('a saved session cannot move to another Bot or survive a current-chat change', async t => {
  const f = fixture(t)
  const first = await f.connect()
  await sendStartup(f, first.wire)
  first.wire.close()
  const second = await f.connect({ kind: 'bind', botId: 'other', sessionId: 'moss-session' })
  assert.equal(second.wire.readyState, 3)
  assert.equal(f.opened.length, 1)
})

test('a session.closed receipt cannot subsequently be resumed', async t => {
  const f = fixture(t)
  const first = await f.connect()
  await sendStartup(f, first.wire)
  first.wire.receive({ action: 'session.close' })
  f.upstream.receive({ action: 'session.closed', data: { session_id: 'moss-session', usage: {} } })
  first.wire.close()
  const second = await f.connect({ kind: 'bind', botId: 'bot', sessionId: 'moss-session' })
  assert.equal(second.wire.readyState, 3)
  assert.equal(f.opened.length, 1)
})

test('a pending credential read does not authorize a second bind or create a late upstream', async t => {
  const f = fixture(t)
  const pending = Promise.withResolvers()
  f.credentials.describe = () => pending.promise
  const { wire } = await f.connect()
  wire.receive({ kind: 'bind', botId: 'other', sessionId: null })
  assert.equal(wire.readyState, 3)
  pending.resolve({ configured: true })
  await tick()
  assert.equal(f.opened.length, 0)
})

test('a late upstream created after peer cancellation is closed without a bound reply', async t => {
  const pending = Promise.withResolvers()
  const f = fixture(t, { openUpstream: () => pending.promise })
  const { wire } = await f.connect()
  f.abort.abort()
  const late = new Wire()
  pending.resolve(late)
  await tick()
  assert.equal(late.readyState, 3)
  assert.equal(jsonSent(wire).some(message => message.kind === 'bound'), false)
})

for (const kind of ['disabled', 'odd', 'oversize']) {
  test(`host refuses ${kind} microphone frames rather than sending them upstream`, async t => {
    const f = fixture(t)
    const { wire } = await f.connect()
    await sendStartup(f, wire)
    if (kind !== 'disabled') wire.receive({ action: 'mic_state', enabled: true })
    const before = f.upstream.sent.length
    wire.receive(new Uint8Array(kind === 'odd' ? 3 : kind === 'oversize' ? 32002 : 2))
    assert.equal(wire.readyState, 3)
    assert.equal(f.upstream.sent.length, before)
  })
}

for (const state of ['closing', 'backpressured']) {
  test(`host refuses a ${state} upstream before accepting another input frame`, async t => {
    const f = fixture(t)
    const { wire } = await f.connect()
    await sendStartup(f, wire)
    if (state === 'closing') f.upstream.readyState = 2
    else f.upstream.bufferedAmount = 2 * 1024 * 1024 + 1
    const before = f.upstream.sent.length
    wire.receive({ action: 'mic_state', enabled: true })
    assert.equal(wire.readyState, 3)
    assert.equal(f.upstream.sent.length, before)
  })
}

for (const buffered of [undefined, NaN, -1, 2 * 1024 * 1024 - 1]) {
  test(`host rejects invalid or overflowing upstream credit ${String(buffered)}`, async t => {
    const f = fixture(t)
    const { wire } = await f.connect()
    await sendStartup(f, wire)
    f.upstream.bufferedAmount = buffered
    const before = f.upstream.sent.length
    wire.receive({ action: 'mic_state', enabled: true })
    assert.equal(wire.readyState, 3)
    assert.equal(f.upstream.sent.length, before)
  })
}

for (const format of ['text', 'pcm']) {
  test(`host counts the next ${format} frame against remaining upstream credit`, async t => {
    const f = fixture(t)
    const { wire } = await f.connect()
    await sendStartup(f, wire)
    wire.receive({ action: 'mic_state', enabled: true })
    const frame = format === 'text'
      ? { action: 'conversation.item.create', item: { id: 'unicode', type: 'message', role: 'user', content: '你好' } }
      : new Uint8Array([1, 2, 3, 4])
    const bytes = format === 'text' ? Buffer.byteLength(JSON.stringify(frame)) : frame.byteLength
    f.upstream.bufferedAmount = 2 * 1024 * 1024 - bytes + 1
    const before = f.upstream.sent.length
    wire.receive(frame)
    assert.equal(wire.readyState, 3)
    assert.equal(f.upstream.sent.length, before)
  })
}

test('host refuses assistant/tool payloads and uncorrelated response creation', async t => {
  const f = fixture(t)
  const { wire } = await f.connect()
  await sendStartup(f, wire)
  const before = f.upstream.sent.length
  wire.receive({ action: 'response.create', event_id: 'fake', response: { tools: [{ type: 'function' }] } })
  assert.equal(wire.readyState, 3)
  assert.equal(f.upstream.sent.length, before)
})

test('host accepts correlated cancellation and playback receipts without extra renderer fields', async t => {
  const f = fixture(t)
  const { wire } = await f.connect()
  await sendStartup(f, wire)
  f.upstream.receive({ action: 'response.created', data: { run_id: 'run', turn_id: 'turn' } })
  wire.receive({ action: 'response.cancel', run_id: 'run', tools: ['evil'] })
  wire.receive({ action: 'playback.stopped', run_id: 'run', turn_id: 'turn', played_audio_ms: 0, secret: 'untrusted' })
  assert.deepEqual(jsonSent(f.upstream).slice(-2), [
    { action: 'response.cancel', run_id: 'run' },
    { action: 'playback.stopped', run_id: 'run', turn_id: 'turn', played_audio_ms: 0 },
  ])
})

test('peer cancellation destroys a TCP upgrade that has not produced a WebSocket yet', async t => {
  class StalledServer {
    handleUpgrade() {}
    close() {}
  }
  const f = fixture(t, { WebSocketServer: StalledServer })
  const { tcp } = await f.connect(null)
  f.abort.abort()
  assert.equal(tcp.destroyed, true)
})

test('an authenticated binding cannot keep an unconfigured upstream open indefinitely', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const f = fixture(t)
  const { wire } = await f.connect()
  assert.equal(wire.readyState, 1)
  t.mock.timers.tick(10000)
  assert.equal(wire.readyState, 3)
  assert.equal(f.upstream.readyState, 3)
})

test('a stalled renderer cannot retain a completed upstream lease beyond the final ACK deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const f = fixture(t)
  const { wire } = await f.connect()
  await sendStartup(f, wire)
  f.upstream.receive({ action: 'session.closed', data: { session_id: 'moss-session', usage: {} } })
  wire.bufferedAmount = 100
  f.upstream.close()
  assert.equal(wire.readyState, 1)
  t.mock.timers.tick(2000)
  assert.equal(wire.readyState, 3)
})

for (const reason of ['cancel', 'timeout']) {
  test(`the default upstream factory contains CONNECTING socket errors on ${reason}`, async t => {
    const requestSeen = Promise.withResolvers()
    const server = createServer(() => requestSeen.resolve())
    server.on('clientError', (_error, socket) => socket.destroy())
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    t.after(() => { server.closeAllConnections(); server.close() })
    let connecting
    class HangingSocket extends WebSocket {
      constructor(url, init) {
        assert.equal(url, 'wss://api.mosi.cn/v1/realtime?model=moss-live-1.1')
        super(`ws://127.0.0.1:${server.address().port}/`, init)
        connecting = this
      }
    }
    const f = fixture(t, { openUpstream: undefined, loadUpstreamSocket: async () => HangingSocket })
    if (reason === 'timeout') t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
    const { wire } = await f.connect()
    await requestSeen.promise
    assert.equal(connecting.readyState, 0)
    const closed = new Promise(resolve => connecting.once('close', resolve))
    if (reason === 'cancel') f.abort.abort()
    else t.mock.timers.tick(10000)
    await closed
    assert.equal(connecting.readyState, 3)
    assert.equal(wire.readyState, 3)
    assert.equal(wire.sent.join('').includes('mock-key-not-real'), false)
  })
}

test('a real loopback WebSocket carries bound JSON and PCM through the shared text transport', async t => {
  const f = fixture(t, { WebSocketServer, createTransport: createMossLiveTransport })
  const server = createServer()
  server.on('upgrade', (request, socket, head) => { void f.route.handler(request, socket, head) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  const raw = new WebSocket(`ws://127.0.0.1:${server.address().port}/api/bot/speech-live`)
  raw.on('error', () => {})
  t.after(() => raw.terminate())
  await new Promise((resolve, reject) => { raw.once('open', resolve); raw.once('error', reject) })
  const socket = createMossLiveTransport(raw)
  const received = []
  const waitFor = predicate => new Promise((resolve, reject) => {
    const timer = setTimeout(() => { socket.removeEventListener('message', onMessage); reject(new Error('No expected loopback frame')) }, 1000)
    const onMessage = event => {
      if (!predicate(event.data)) return
      clearTimeout(timer)
      socket.removeEventListener('message', onMessage)
      resolve(event.data)
    }
    socket.addEventListener('message', onMessage)
  })
  socket.addEventListener('message', event => received.push(event.data))
  const bound = waitFor(data => typeof data === 'string' && JSON.parse(data).kind === 'bound')
  socket.send(JSON.stringify({ kind: 'bind', botId: 'bot', sessionId: null }))
  assert.deepEqual(JSON.parse(await bound), { kind: 'bound', config })
  // The ordinary protocol adapter performs the same serialized handshake.
  for (const [request, response] of [
    [{ action: 'attach_session' }, { action: 'session_attached', data: { session_id: 'wire-session', memory_scope: 'session', delegation: 'client' } }],
    [{ action: 'change_voice' }, { action: 'voice_changed', data: { name: 'voice' } }],
    [{ action: 'session.update' }, { action: 'session.updated', data: { error: '' } }],
    [{ action: 'media.configure' }, { action: 'media.configured', data: { error: '', playback: 'client', input_audio: { format: 'pcm16', sample_rate: 16000, channels: 1 }, output_audio: { format: 'pcm16', sample_rate: 48000, channels: 1 } } }],
  ]) {
    const arrived = new Promise(resolve => {
      const send = f.upstream.send.bind(f.upstream)
      f.upstream.send = value => { send(value); resolve() }
    })
    socket.send(JSON.stringify(request))
    await arrived
    const reply = waitFor(data => typeof data === 'string' && JSON.parse(data).action === response.action)
    f.upstream.receive(response)
    await reply
  }
  const pcm = waitFor(data => data instanceof ArrayBuffer)
  f.upstream.receive({ action: 'response.audio.context', data: { run_id: 'run', turn_id: 'turn', chunk_id: 'chunk' } })
  f.upstream.receive(new Uint8Array([1, 2]))
  assert.deepEqual(new Uint8Array(await pcm), new Uint8Array([1, 2]))
  assert.equal(JSON.parse(received.at(-2)).action, 'response.audio.context')
  const receipt = waitFor(data => typeof data === 'string' && JSON.parse(data).action === 'session.closed')
  f.upstream.receive({ action: 'session.closed', data: { session_id: 'wire-session', usage: { audio_duration_ms: 0, video_duration_ms: 0, web_search_count: 0 } } })
  f.upstream.close()
  assert.equal(JSON.parse(await receipt).action, 'session.closed')
  socket.close()
})
