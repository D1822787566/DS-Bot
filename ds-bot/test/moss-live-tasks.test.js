import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { createMossLiveTasks } from '../src/host/moss-live-tasks.js'
import { createRunCoordinator } from '../src/host/api/runs.js'
import { install as installMossLiveHost } from '../src/host/moss-live.js'

async function setup(t) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-moss-tasks-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({ version: 1, revision: 1, whaleStored: true,
    mainBotIds: ['a'], bots: { a: { id: 'a', sessionId: 'chat-a', name: 'Teacher', model: 'mock/v1', instructions: '', createdAt: 1 },
      b: { id: 'b', sessionId: 'chat-b', name: 'Other', instructions: '', createdAt: 2 } },
    rooms: {}, exchanges: [], exchangeTurns: {}, prefs: {}, questions: {} }))
  const agents = new Map(), prompts = []
  const ctx = fakeContext({ services: { agents } })
  let seq = 0, turn = 0
  const sessions = new Map()
  const session = sid => {
    if (!sessions.has(sid)) {
      const events = []
      const s = { id: sid, events, seq: 1, snapshotEvents: () => [...events], header: {}, requestHeader: () => ({ config: { provider: 'mock' } }) }
      sessions.set(sid, s)
      agents.set(sid, { id: sid, session: s, status: 'idle', inbox: { nextStep: [], nextTurn: [] }, cancelled: 0,
        cancel() { this.cancelled++; emit(sid, 'turn/end', { turn: rt.live.get(sid)?.turn, reason: { kind: 'aborted', reason: { kind: 'user' } } }) } })
    }
    return sessions.get(sid)
  }
  const emit = (sid, type, data) => {
    const s = session(sid), event = { type, data, seq: ++seq, time: Date.now() }
    s.events.push(event); s.seq = seq + 1
    for (const listener of ctx.listeners.get('session/event') ?? []) listener(s, event)
  }
  ctx.workspaceRegistry = { get: () => undefined, list: () => [], archiveSession: async () => {} }
  ctx.sessions = { flush: async () => true, rename: async () => {} }
  ctx.sessionController = {
    resolveAgent: async sid => { session(sid); return { agent: agents.get(sid) } },
    page: async ({ address }) => ({ records: session(address.sessionId).events.map(event => ({ event })), hasMore: false }),
    prompt: async args => {
      prompts.push(args)
      session(args.sessionId)
      emit(args.sessionId, 'turn/start', { turn: ++turn })
      emit(args.sessionId, 'user/message', { source: { kind: 'user', rpcId: args.requestId }, content: args.content })
    },
  }
  const rt = createRuntime(ctx, { home, memory: false })
  await rt.load()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const finish = (text = 'Finished.') => {
    emit('chat-a', 'assistant/message', { message: { content: [{ type: 'text', text }] } })
    emit('chat-a', 'turn/end', { turn, reason: { kind: 'completed' } })
  }
  return { home, rt, ctx, agents, prompts, emit, finish,
    openApproval: () => {
      const abort = new AbortController()
      t.after(() => abort.abort())
      const chain = [...(ctx.listeners.get('approval/request') ?? [])]
      let index = 0
      const request = { agent: agents.get('chat-a'), toolName: 'mock-write', reason: 'Needs approval', callId: 'mock-call', signal: abort.signal }
      const next = () => {
        const fn = chain[index++]
        return fn ? fn(request, next) : new Promise(resolve => abort.signal.addEventListener('abort', () => resolve('cancelled'), { once: true }))
      }
      return next()
    },
  }
}

test('host-internal Runs reuse chat dispatch, durable idempotency and explicit origin without API credentials', async t => {
  const h = await setup(t)
  assert.ok(h.rt.mossLiveRuns, 'the actual coordinator supplies the host-only service')
  const first = await h.rt.mossLiveRuns.start({ botId: 'a', text: 'Check the mock result.', idempotencyKey: 'mlm:a:s:d1' })
  const repeated = await h.rt.mossLiveRuns.start({ botId: 'a', text: 'Check the mock result.', idempotencyKey: 'mlm:a:s:d1' })
  assert.equal(repeated.run.runId, first.run.runId)
  assert.equal(repeated.replayed, true)
  assert.equal(h.prompts.length, 1)
  assert.equal(h.prompts[0].mode, 'queue')
  assert.match(h.prompts[0].requestId, /^moss-live:/)
  const work = h.rt.coordDb.getWork(`api:${first.run.runId}`)
  assert.equal(work.originKind, 'moss-live')
  assert.equal(work.apiMeta.tokenId, null)
  assert.equal(work.apiMeta.originKind, 'moss-live')
  await assert.rejects(h.rt.mossLiveRuns.start({ botId: 'a', text: 'Changed payload.', idempotencyKey: 'mlm:a:s:d1' }), { code: 'api/idempotency-conflict' })
})

test('internal Run subscribers see completion while the external gateway is disabled', async t => {
  const h = await setup(t)
  const { run } = await h.rt.mossLiveRuns.start({ botId: 'a', text: 'Task.', idempotencyKey: 'mlm:a:s:d1' })
  const events = []
  h.rt.mossLiveRuns.subscribe({ botId: 'a', runId: run.runId, onEvent: event => events.push(event) })
  h.finish('The checked result.')
  assert.ok(events.some(event => event.event === 'run.completed'))
  assert.equal(h.rt.mossLiveRuns.get({ botId: 'a', runId: run.runId }).status, 'completed')
  assert.throws(() => h.rt.mossLiveRuns.get({ botId: 'b', runId: run.runId }), { code: 'run/not-found' })
})

test('owned current turn cancellation uses no global stop and active modification does not pretend to apply', async t => {
  const h = await setup(t)
  const { run } = await h.rt.mossLiveRuns.start({ botId: 'a', text: 'Task.', idempotencyKey: 'mlm:a:s:d1' })
  h.rt.stopChat = () => { throw new Error('global stop forbidden') }
  const changed = await h.rt.mossLiveRuns.modify({ botId: 'a', runId: run.runId, text: 'New requirement.' })
  assert.equal(changed.applied, false)
  assert.match(changed.message, /not.*applied|cannot.*apply/i)
  assert.equal(h.agents.get('chat-a').cancelled, 0)
  const stopped = await h.rt.mossLiveRuns.cancel({ botId: 'a', runId: run.runId })
  assert.equal(stopped.ok, true)
  assert.equal(stopped.run.status, 'stopped')
  assert.equal(h.agents.get('chat-a').cancelled, 1)
})

test('unrelated busy work, mixed prompts, queued inbox and subagents cannot be preempted', async t => {
  for (const kind of ['prior', 'mixed', 'queued', 'subagents', 'race']) {
    await t.test(kind, async s => {
      const h = await setup(s)
      if (kind === 'prior') {
        h.emit('chat-a', 'turn/start', { turn: 50 })
        h.emit('chat-a', 'user/message', { source: { kind: 'user', rpcId: 'unrelated' }, content: [] })
        await assert.rejects(h.rt.mossLiveRuns.start({ botId: 'a', text: 'Task.', idempotencyKey: 'mlm:a:s:d1' }), { code: 'moss-live/busy' })
        assert.equal(h.prompts.length, 0)
        return
      }
      const { run } = await h.rt.mossLiveRuns.start({ botId: 'a', text: 'Task.', idempotencyKey: 'mlm:a:s:d1' })
      if (kind === 'mixed') h.emit('chat-a', 'user/message', { source: { kind: 'user', rpcId: 'other' }, content: [] })
      if (kind === 'queued') h.agents.get('chat-a').inbox.nextTurn.push({ source: { rpcId: 'other' } })
      if (kind === 'subagents') h.rt.hasSubagents = () => true
      if (kind === 'race') {
        const load = h.rt.load
        h.rt.load = async () => {
          await load()
          h.emit('chat-a', 'turn/start', { turn: 99 })
          h.emit('chat-a', 'user/message', { source: { kind: 'user', rpcId: 'other' }, content: [] })
        }
      }
      const result = await h.rt.mossLiveRuns.cancel({ botId: 'a', runId: run.runId })
      assert.equal(result.ok, false)
      assert.equal(result.code, 'moss-live/unsafe-stop')
      assert.equal(h.agents.get('chat-a').cancelled, 0)
    })
  }
})

const dispatch = (overrides = {}) => ({ type: 'dispatch', botId: 'a', sessionId: 'moss-s', delegationId: 'd1',
  idempotencyKey: 'mlm:a:moss-s:d1', mode: 'chat', objective: 'Check this result.', context: [{ role: 'user', content: 'Only use mock data.' }], ...overrides })

async function taskHost(t) {
  const h = await setup(t)
  class Wire extends EventTarget {
    readyState = 1
    bufferedAmount = 0
    sent = []
    send(value) { this.sent.push(value) }
    receive(value) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(value) })) }
    close() { this.readyState = 3; this.dispatchEvent(new Event('close')) }
  }
  const json = wire => wire.sent.filter(value => typeof value === 'string').map(value => JSON.parse(value))
  let route, upstream
  const peer = { id: 'main-window', principal: { kind: 'owner' }, signal: new AbortController().signal }
  const services = {
    webServer: { host: '127.0.0.1', registerUpgrade(value) { route = value; return () => {} } },
    connection: { browserPeer: peer, allowsRemoteAuthorities: false, admitConnection: () => ({ peer, release: async () => {} }) },
    credentials: { describe: async () => ({ configured: true }), resolve: async () => ({ value: 'mock-key-not-real' }) },
  }
  const get = h.ctx.get; h.ctx.get = name => services[name] ?? get(name)
  class Server { handleUpgrade(request, _socket, _head, done) { done(request.wire) } close() {} }
  installMossLiveHost(h.rt, { WebSocketServer: Server, createTransport: raw => raw,
    openUpstream: async () => { upstream = new Wire(); return upstream } })
  const wait = async predicate => {
    const deadline = Date.now() + 5000
    while (!predicate() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5))
    assert.ok(predicate(), 'isolated host event did not settle')
  }
  const connect = async resume => {
    const wire = new Wire(), tcp = { end() {}, destroy() {} }
    await route.handler({ wire }, tcp, Buffer.alloc(0))
    wire.receive({ kind: 'bind', botId: 'a', sessionId: resume ? 'actual-moss-session' : null })
    await wait(() => json(wire).some(value => value.kind === 'bound'))
    wire.receive({ action: 'attach_session' }); upstream.receive({ action: 'session_attached', data: { session_id: 'actual-moss-session', memory_scope: 'session', delegation: 'client' } })
    const config = h.rt.mossLiveConfig('a')
    wire.receive({ action: 'change_voice' }); upstream.receive({ action: 'voice_changed', data: { name: config.voiceId } })
    wire.receive({ action: 'session.update' }); upstream.receive({ action: 'session.updated', data: { error: '' } })
    wire.receive({ action: 'media.configure' }); upstream.receive({ action: 'media.configured', data: { error: '', playback: 'client', input_audio: { format: 'pcm16', sample_rate: 16000, channels: 1 }, output_audio: { format: 'pcm16', sample_rate: 48000, channels: 1 } } })
    return wire
  }
  const delegate = id => upstream.receive({ action: 'session.delegation.created', data: { delegation: { type: 'delegation', target: 'client', id }, objective: 'Use mock data only.', context: [], owner_turn_id: 'turn', purpose: 'task' } })
  return { ...h, json, wait, connect, delegate, get upstream() { return upstream } }
}

test('authenticated host and actual Run coordinator settle real mock dispatch, approval waiting and completion across reconnect', async t => {
  const h = await taskHost(t), first = await h.connect(false)
  h.delegate('host-task'); await h.wait(() => h.prompts.length === 1)
  void h.openApproval()
  await h.wait(() => h.json(h.upstream).some(value => value.action === 'session.commentary.append' && value.status === 'in_progress'))
  const waiting = h.json(h.upstream).findLast(value => value.status === 'in_progress')
  assert.match(waiting.content, /existing approval|question/)
  const approval = h.rt.approvalsView()[0]
  assert.ok(approval)
  // Only this simulated local user answers the real approval bus, never the
  // realtime bridge or its internal Run capability.
  h.rt.answerApproval(approval.id, 'allow', { channel: 'local' })
  first.close(); h.finish('Result from actual coordinator.')
  await h.connect(true); h.delegate('host-task')
  await h.wait(() => h.json(h.upstream).some(value => value.status === 'completed'))
  assert.equal(h.prompts.length, 1)
  const done = h.json(h.upstream).findLast(value => value.status === 'completed')
  assert.equal(done.action, 'session.commentary.append'); assert.equal(done.content, 'Result from actual coordinator.')
  assert.ok(done.event_id); assert.equal(done.delegation_id, 'host-task'); assert.equal(done.data, undefined)
})

test('authenticated host cancellation reaches only its actual exclusively owned Run', async t => {
  const h = await taskHost(t); await h.connect(false)
  h.delegate('cancel-work'); await h.wait(() => h.prompts.length === 1)
  h.upstream.receive({ action: 'session.delegation.cancelled', data: { delegation_id: 'cancel-work' } })
  await h.wait(() => h.agents.get('chat-a').cancelled === 1)
  await h.wait(() => h.json(h.upstream).some(value => value.delegation_id === null))
  assert.match(h.json(h.upstream).at(-1).content, /confirmed.*stopped/)
  assert.equal(h.agents.has('chat-b') ? h.agents.get('chat-b').cancelled : 0, 0)
  assert.equal(h.json(h.upstream).some(value => value.type === 'cancel-intent'), false)
})

test('delegation adapter binds current Bot and reports meaningful states, never step chatter or approvals', async t => {
  const h = await setup(t), bindings = [], reports = []
  const tasks = createMossLiveTasks(h.rt, { botId: 'a', sessionId: 'moss-s', isCurrent: () => true,
    onBind: value => bindings.push(value), onReport: value => reports.push(value) })
  const first = await tasks.handle(dispatch())
  assert.equal(first.runId, bindings[0].runId)
  assert.equal(bindings[0].botId, 'a')
  assert.equal(await tasks.handle(dispatch()), first)
  assert.equal(h.prompts.length, 1)
  assert.match(h.prompts[0].content[0].text, /Check this result/)
  assert.match(h.prompts[0].content[0].text, /Only use mock data/)
  const before = reports.length
  h.emit('chat-a', 'tool/call', { callId: 'mock-tool', name: 'read' })
  h.emit('chat-a', 'tool/result', { message: { toolCallId: 'mock-tool', content: [] } })
  assert.equal(reports.length, before)
  assert.equal(h.rt.mossLiveRuns.respond, undefined, 'there is no approval responder')
  h.finish('A'.repeat(3000))
  assert.equal(reports.at(-1).status, 'completed')
  assert.equal([...reports.at(-1).text].length, 2000)
  assert.ok(reports.every((row, index) => row.sequence === index))
  tasks.dispose()
})

test('adapter rejects crossed bindings and duplicate payload changes; speech interruption and disposal never cancel work', async t => {
  const h = await setup(t)
  let current = true
  const tasks = createMossLiveTasks(h.rt, { botId: 'a', sessionId: 'moss-s', isCurrent: () => current })
  await assert.rejects(tasks.handle(dispatch({ botId: 'b' })), { code: 'moss-live/invalid' })
  await assert.rejects(tasks.handle(dispatch({ sessionId: 'other' })), { code: 'moss-live/invalid' })
  const row = await tasks.handle(dispatch())
  await assert.rejects(tasks.handle(dispatch({ objective: 'Altered.' })), { code: 'api/idempotency-conflict' })
  assert.equal(await tasks.handle({ action: 'response.interrupted' }), null)
  assert.equal(await tasks.handle({ type: 'answer-cancel' }), null)
  current = false
  await assert.rejects(tasks.handle({ type: 'cancel-intent', botId: 'a', sessionId: 'moss-s', delegationId: 'd1', runId: row.runId }), { code: 'moss-live/unavailable' })
  tasks.dispose()
  assert.equal(h.agents.get('chat-a').cancelled, 0)
})

test('a cancellation racing dispatch waits for its own Run and cannot target another resource', async t => {
  const h = await setup(t)
  const tasks = createMossLiveTasks(h.rt, { botId: 'a', sessionId: 'moss-s', isCurrent: () => true })
  const pending = tasks.handle(dispatch())
  const stopped = tasks.handle({ type: 'cancel-intent', botId: 'a', sessionId: 'moss-s', delegationId: 'd1' })
  const row = await pending, result = await stopped
  assert.equal(result.ok, true)
  assert.equal(result.run.runId, row.runId)
  assert.equal(h.agents.get('chat-a').cancelled, 1)
  await assert.rejects(tasks.handle({ type: 'cancel-intent', botId: 'a', sessionId: 'moss-s', delegationId: 'd1', runId: 'another' }), { code: 'moss-live/invalid' })
  tasks.dispose()
})

test('real approval waits are reported as waiting_human and cannot be answered by the adapter', async t => {
  const h = await setup(t), reports = []
  const tasks = createMossLiveTasks(h.rt, { botId: 'a', sessionId: 'moss-s', isCurrent: () => true,
    onReport: value => reports.push(value) })
  await tasks.handle(dispatch())
  void h.openApproval()
  for (let n = 0; n < 100 && !reports.some(row => row.status === 'waiting_human'); n++) await new Promise(resolve => setImmediate(resolve))
  assert.equal(reports.at(-1).status, 'waiting_human')
  assert.match(reports.at(-1).text, /on screen/)
  assert.ok(h.rt.approvalsView().length > 0)
  assert.equal(tasks.respond, undefined)
  tasks.dispose()
})

test('persisted internal idempotency survives coordinator recreation and cannot leak through an external principal', async t => {
  const h = await setup(t)
  const { run } = await h.rt.mossLiveRuns.start({ botId: 'a', text: 'Task.', idempotencyKey: 'mlm:a:s:d1' })
  h.finish()
  const coordinator = createRunCoordinator(h.rt, { acquireRunSlot: () => ({ ok: true, release() {} }) })
  t.after(() => coordinator.dispose())
  const principal = { keyId: 'moss-live', name: 'test', assertBotAccess: () => ({ ok: true }), canAccessBot: () => true }
  assert.equal(coordinator.getRunForPrincipal(run.runId, principal).ok, false)
  assert.deepEqual(coordinator.listRunsForPrincipal(principal), [])
  await assert.rejects(coordinator.startBotRun({ principal, bot: h.rt.botOf('a'), text: 'Task.', idempotencyKey: 'mlm:a:s:d1' }), { code: 'api/idempotency-conflict' })
  const replay = await coordinator.mossLiveRuns.start({ botId: 'a', text: 'Task.', idempotencyKey: 'mlm:a:s:d1' })
  assert.equal(replay.replayed, true)
  assert.equal(replay.run.runId, run.runId)
  assert.equal(h.prompts.length, 1)
})

test('concurrent independent delegations cannot both reserve one idle Bot', async t => {
  const h = await setup(t)
  const gate = Promise.withResolvers(), entered = Promise.withResolvers()
  const ensure = h.rt.ensureCapabilities
  h.rt.ensureCapabilities = async (...args) => { entered.resolve(); await gate.promise; return ensure(...args) }
  const first = h.rt.mossLiveRuns.start({ botId: 'a', text: 'First.', idempotencyKey: 'mlm:a:s:d1' })
  await entered.promise
  const second = h.rt.mossLiveRuns.start({ botId: 'a', text: 'Second.', idempotencyKey: 'mlm:a:s:d2' }).then(
    value => ({ value }), error => ({ error }))
  await new Promise(resolve => setImmediate(resolve))
  gate.resolve()
  await first
  assert.equal((await second).error?.code, 'moss-live/busy')
  assert.equal(h.prompts.length, 1)
})
