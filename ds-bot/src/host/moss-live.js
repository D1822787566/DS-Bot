import { isIP } from 'node:net'
import { createMossLiveTransport, MOSS_LIVE_MAX_FRAME, MOSS_LIVE_MAX_WIRE } from '../shared/moss-live/transport.js'
import { loadWs } from './im/platforms/socket.js'
import { serviceOf } from './services.js'
import { createMossLiveTools, MOSS_LIVE_TOOLS } from './moss-live-tools.js'
import { createMossLiveScreenRelay } from './moss-live-screen.js'
import { createMossLiveTaskSession } from './moss-live-task-session.js'
import { createMossLiveVisualPolicy } from './moss-live-visual-policy.js'

const PATH = '/api/bot/speech-live'
const URL = 'wss://api.mosi.cn/v1/realtime?model=moss-live-1.1'
const KEY = 'MOSS_API_KEY'
const DEADLINE_MS = 10_000
const RESUME_MS = 10 * 60_000
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const id = value => typeof value === 'string' && value.length > 0 && value.length <= 256
const itemId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value) && !value.startsWith('item_')
const loopback = host => host === 'localhost' || host === '::1' || host === '[::1]' || (typeof host === 'string' && isIP(host) === 4 && host.startsWith('127.'))
const contained = new WeakSet()
const containErrors = socket => {
  if (!socket || contained.has(socket) || typeof socket.addEventListener !== 'function') return
  contained.add(socket)
  // ws emits a later error when a CONNECTING socket is closed; it must stay
  // contained after the operation's temporary listeners have been removed.
  socket.addEventListener('error', () => {})
}
async function fallbackCredential(rt) {
  try {
    await rt.loadSecrets?.()
    const value = rt.secretValue?.(KEY)
    return typeof value === 'string' && value.trim() !== '' ? { value } : undefined
  } catch { return undefined }
}
async function hostCredential(rt, store) {
  try {
    if ((await store?.describe?.(KEY))?.configured === true) return await store.resolve(KEY)
  } catch { /* try the DS Bot host vault below */ }
  return fallbackCredential(rt)
}
const closeSocket = socket => {
  containErrors(socket)
  try { socket?.close(1000, 'Realtime connection closed') } catch { /* already closed */ }
  if (typeof socket?.terminate === 'function') {
    try { socket.terminate() } catch { /* already closed */ }
  }
}

async function openUpstream(url, { headers, signal }, loadSocket = loadWs) {
  const Ws = await loadSocket()
  signal.throwIfAborted()
  const socket = new Ws(url, { headers, followRedirects: false, maxPayload: MOSS_LIVE_MAX_FRAME, handshakeTimeout: DEADLINE_MS })
  containErrors(socket)
  socket.binaryType = 'arraybuffer'
  return new Promise((resolve, reject) => {
    const finish = (error) => {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      socket.removeEventListener('open', opened)
      socket.removeEventListener('error', failed)
      socket.removeEventListener('close', failed)
      if (error) { closeSocket(socket); reject(new Error('Realtime connection unavailable')) }
      else resolve(socket)
    }
    const opened = () => finish()
    const failed = () => finish(true)
    const abort = () => finish(true)
    const timer = setTimeout(failed, DEADLINE_MS)
    timer.unref?.()
    socket.addEventListener('open', opened, { once: true })
    socket.addEventListener('error', failed, { once: true })
    socket.addEventListener('close', failed, { once: true })
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
  })
}

function hostConfig(rt, botId) {
  const source = rt.mossLiveConfig?.(botId)
  if (!object(source) || source.botId !== botId || !id(source.voiceId) || !object(source.persona)
    || typeof source.instructions !== 'string' || [...source.instructions].length > 16000
    || !['zh', 'en', 'ja', 'ko', 'de', 'fr', 'es', 'ru', 'it', 'pt', 'tr', 'el', 'id', 'ms'].includes(source.replyLanguage)) throw new Error('Invalid realtime configuration')
  const persona = {}
  if (source.persona.name !== undefined) {
    if (typeof source.persona.name !== 'string' || source.persona.name.length > 256) throw new Error('Invalid persona')
    persona.name = source.persona.name
  }
  if (source.persona.aliases !== undefined) {
    if (!Array.isArray(source.persona.aliases) || source.persona.aliases.length > 32 || source.persona.aliases.some(value => !id(value))) throw new Error('Invalid persona')
    persona.aliases = [...source.persona.aliases]
  }
  if (source.persona.prompt !== undefined) {
    if (typeof source.persona.prompt !== 'string' || [...source.persona.prompt].length > 8000) throw new Error('Invalid persona')
    persona.prompt = source.persona.prompt
  }
  return { botId, voiceId: source.voiceId, persona, instructions: source.instructions, replyLanguage: source.replyLanguage }
}

export function install(rt, options = {}) {
  const { ctx } = rt
  const leases = new Map()
  const resumable = new Map()
  let taskGeneration = 0
  let disposed = false
  let serverPromise
  const supported = () => {
    const web = serviceOf(ctx, 'webServer')
    const connection = serviceOf(ctx, 'connection')
    return !disposed && typeof web?.registerUpgrade === 'function' && loopback(web.host)
      && connection?.allowsRemoteAuthorities === false && connection.browserPeer?.principal?.kind === 'owner'
      && id(connection.browserPeer.id) && connection.browserPeer.signal?.aborted === false
      && typeof connection.browserPeer.signal.addEventListener === 'function'
      && typeof rt.readOnly === 'function'
      && (typeof connection.admitConnection === 'function' || typeof connection.admit === 'function')
  }
  rt.mossLiveStatus = async () => {
    let configured = false
    try { configured = (await serviceOf(ctx, 'credentials')?.describe(KEY))?.configured === true } catch { /* no credential metadata */ }
    if (!configured) configured = (await fallbackCredential(rt)) !== undefined
    return { available: supported(), configured }
  }
  const valid = lease => {
    try {
      if (!supported() || lease.closed || lease.taskGeneration !== taskGeneration || lease.peer.signal.aborted || lease.peer.id !== serviceOf(ctx, 'connection')?.browserPeer.id
        || rt.readOnly() !== undefined) return false
      if (!lease.botId) return true
      return rt.botOf?.(lease.botId) !== undefined && rt.chatOf?.(lease.botId) === lease.chatId
        && rt.chatOwners?.get(lease.chatId) === lease.botId
        && JSON.stringify(hostConfig(rt, lease.botId)) === lease.configKey
    } catch { return false }
  }
  const removeSaved = peerId => {
    const saved = resumable.get(peerId)
    if (!saved) return
    clearTimeout(saved.timer)
    saved.taskSession?.dispose()
    resumable.delete(peerId)
  }
  const finish = (lease, preserve = false) => {
    if (lease.closed || lease.finishing) return
    lease.finishing = true
    const historyReady = Promise.resolve().then(() => lease.history?.close()).then(() => {
      void Promise.resolve().then(() => rt.finishMossLiveReview?.(lease.botId)).catch(() => {})
    }).catch(() => {})
    lease.taskSession?.detach()
    if (preserve && lease.mossId && !lease.ended && valid(lease)) {
      removeSaved(lease.peer.id)
      const saved = { botId: lease.botId, chatId: lease.chatId, configKey: lease.configKey, sessionId: lease.mossId,
        callId: lease.history?.callId, historyReady, toolState: lease.toolState, taskSession: lease.taskSession, until: Date.now() + RESUME_MS }
      saved.timer = setTimeout(() => { if (resumable.get(lease.peer.id) === saved) removeSaved(lease.peer.id) }, RESUME_MS)
      saved.timer.unref?.()
      resumable.set(lease.peer.id, saved)
      while (resumable.size > 64) removeSaved(resumable.keys().next().value)
    } else { removeSaved(lease.peer.id); lease.taskSession?.dispose() }
    lease.screen?.close()
    lease.closed = true
    lease.tools?.close()
    lease.abort.abort()
    clearTimeout(lease.deadline)
    clearTimeout(lease.drainDeadline)
    clearInterval(lease.guard)
    lease.peer.signal.removeEventListener('abort', lease.peerAbort)
    for (const [socket, event, listener] of lease.listeners) socket.removeEventListener(event, listener)
    lease.listeners.length = 0
    closeSocket(lease.upstream)
    closeSocket(lease.transport)
    closeSocket(lease.raw)
    if (!lease.raw) {
      try { lease.tcp.destroy() } catch { /* already closed */ }
    }
    if (leases.get(lease.peer.id) === lease) leases.delete(lease.peer.id)
    void Promise.resolve().then(() => lease.release?.()).catch(() => {})
  }
  const fail = lease => {
    if (lease.closed) return
    try { lease.transport?.send(JSON.stringify({ kind: 'error', code: 'realtime_unavailable' })) } catch { /* unavailable transport */ }
    finish(lease)
  }
  const listen = (lease, socket, event, listener) => {
    socket.addEventListener(event, listener)
    lease.listeners.push([socket, event, listener])
  }
  const send = (lease, socket, value) => {
    const bytes = typeof value === 'string' ? Buffer.byteLength(value) : value.byteLength
    if (!valid(lease) || socket?.readyState !== 1 || !Number.isFinite(socket.bufferedAmount) || socket.bufferedAmount < 0
      || socket.bufferedAmount + bytes > MOSS_LIVE_MAX_FRAME) { fail(lease); return false }
    try { socket.send(value); return true } catch { fail(lease); return false }
  }
  const checkLeases = () => {
    for (const lease of leases.values()) if (!valid(lease)) fail(lease)
    for (const [peerId, saved] of resumable) if (saved.until < Date.now() || saved.taskSession?.isOwned() === false) removeSaved(peerId)
  }
  const upstreamClosed = lease => {
    if (lease.closed) return
    if (!lease.ended) { finish(lease, true); return }
    // The final usage receipt may still be in the local carrier's ACK window.
    // Let it arrive before closing, without retaining a stalled renderer forever.
    lease.draining = true
    if (lease.transport.bufferedAmount === 0) { finish(lease); return }
    lease.drainDeadline ??= setTimeout(() => finish(lease), 2000)
    lease.drainDeadline.unref?.()
  }

  function upstreamMessage(lease, event) {
    if (!valid(lease)) { fail(lease); return }
    const raw = event.data
    if (typeof raw !== 'string') {
      const bytes = raw instanceof ArrayBuffer ? new Uint8Array(raw) : raw
      if (lease.phase !== 'ready' || !(bytes instanceof Uint8Array) || !bytes.byteLength || bytes.byteLength % 2 || bytes.byteLength > MOSS_LIVE_MAX_FRAME) { fail(lease); return }
      if (lease.history?.audio(bytes) === false) { fail(lease); return }
      rt.noteMossLiveActivity?.(lease.botId)
      send(lease, lease.transport, bytes)
      return
    }
    try {
      if (Buffer.byteLength(raw) > MOSS_LIVE_MAX_FRAME) throw new Error('Oversize frame')
      const message = JSON.parse(raw)
      if (!object(message) || typeof message.action !== 'string' || !object(message.data ?? {})) throw new Error('Invalid event')
      const data = message.data ?? {}
      if (message.action === 'error') throw new Error('Upstream failure')
      if (lease.phase === 'ready' && lease.screen?.server(message)) return
      if (lease.phase === 'ready' && lease.visual?.server(message)) return
      if (message.action === 'input.speech.started' || message.action === 'input.transcript.updated') rt.noteMossLiveActivity?.(lease.botId)
      if (message.action === 'session_attached') {
        if (lease.phase !== 'attach-wait' || !id(data.session_id) || data.memory_scope !== 'session' || data.delegation !== 'client'
          || (lease.requestedId && data.session_id !== lease.requestedId)) throw new Error('Invalid session')
        lease.mossId = data.session_id
        if (!lease.taskSession) {
          const scope = { peer: lease.peer, botId: lease.botId, chatId: lease.chatId, configKey: lease.configKey, taskGeneration: lease.taskGeneration, closed: false }
          lease.taskSession = createMossLiveTaskSession(rt, { botId: lease.botId, sessionId: data.session_id, isOwner: () => valid(scope) })
        }
        if (lease.taskSession.sessionId !== data.session_id || lease.taskSession.botId !== lease.botId) throw new Error('Invalid task session')
        lease.phase = 'voice'
      }
      if (message.action === 'voice_changed') {
        if (lease.phase !== 'voice-wait' || data.name !== lease.config.voiceId) throw new Error('Invalid voice')
        lease.phase = 'session'
      }
      if (message.action === 'session.updated') {
        if (lease.phase !== 'session-wait' || data.error !== '') throw new Error('Invalid configuration')
        lease.phase = 'media'
      }
      if (message.action === 'media.configured') {
        if (lease.phase !== 'media-wait' || data.error !== '' || data.playback !== 'client'
          || data.input_audio?.format !== 'pcm16' || data.input_audio.sample_rate !== 16000 || data.input_audio.channels !== 1
          || data.output_audio?.format !== 'pcm16' || data.output_audio.sample_rate !== 48000 || data.output_audio.channels !== 1) throw new Error('Invalid media')
        lease.phase = 'ready'
        clearTimeout(lease.deadline)
        if (lease.timeZone && !send(lease, lease.upstream, JSON.stringify({ action: 'client_context.update', context: { time_zone: lease.timeZone } }))) return
      }
      if (message.action === 'conversation.item.created') {
        const item = data.item
        if (item?.type === 'message' && item.role === 'user' && lease.texts.get(item.id) === 'writing') lease.texts.set(item.id, 'written')
      }
      if (message.action === 'response.created' && id(data.run_id) && id(data.turn_id)) {
        if (lease.runs.size >= 4096) throw new Error('Run limit')
        lease.runs.set(data.run_id, data.turn_id)
      }
      if (message.action === 'session.closed') {
        if (data.session_id && data.session_id !== lease.mossId) throw new Error('Wrong session')
        lease.ended = true
        lease.microphone = false
        lease.phase = 'ended'
      }
      if (lease.history?.server(message) === false) throw new Error('History unavailable')
      if (lease.phase === 'ready' && lease.tools?.receive(message) === false) throw new Error('Invalid tool event')
      if (['session.delegation.created', 'session.delegation.cancelled', 'session.commentary.appended', 'session.thinking.appended'].includes(message.action)) {
        if (lease.phase === 'ready') {
          if (lease.taskSession?.receive(message) !== true) throw new Error('Invalid task event')
        } else if (!['closing', 'ended'].includes(lease.phase)) throw new Error('Unexpected task event')
      }
      if (send(lease, lease.transport, JSON.stringify(message)) && message.action === 'media.configured' && lease.phase === 'ready') {
          lease.taskSession?.attach({ isCurrent: () => valid(lease) && lease.phase === 'ready',
            send: value => send(lease, lease.upstream, JSON.stringify(value)),
            local: value => send(lease, lease.transport, JSON.stringify(value)) })
      }
    } catch { fail(lease) }
  }

  function rendererMessage(lease, event) {
    if (!valid(lease)) { fail(lease); return }
    if (lease.phase === 'bind') {
      lease.phase = 'binding'
      void bind(lease, event.data).catch(() => fail(lease))
      return
    }
    try {
      const raw = event.data
      if (raw instanceof Uint8Array || raw instanceof ArrayBuffer) {
        const bytes = raw instanceof ArrayBuffer ? new Uint8Array(raw) : raw
        if (lease.phase !== 'ready' || !lease.microphone || !bytes.length || bytes.length % 2 || bytes.length > 32000) throw new Error('Invalid input audio')
        send(lease, lease.upstream, lease.screen.audio(bytes))
        return
      }
      if (typeof raw !== 'string' || Buffer.byteLength(raw) > MOSS_LIVE_MAX_FRAME) throw new Error('Invalid input frame')
      const message = JSON.parse(raw)
      if (!object(message)) throw new Error('Invalid input event')
      if (lease.phase === 'ready' && ['screen.prepare', 'screen.state', 'screen.frame'].includes(message.action)) {
        if (!lease.screen.client(message)) throw new Error('Invalid screen event')
        return
      }
      if (lease.phase === 'ready' && message.action === 'screen.reminders') {
        if (!lease.visual?.client(message)) throw new Error('Invalid visual reminder event')
        return
      }
      let projected
      if (lease.phase === 'attach' && message.action === 'attach_session') {
        projected = { action: 'attach_session', memory_scope: 'session', delegation: { type: 'client' }, ...(lease.requestedId ? { session_id: lease.requestedId } : {}) }
        lease.phase = 'attach-wait'
      } else if (lease.phase === 'voice' && message.action === 'change_voice') {
        projected = { action: 'change_voice', voice_name: lease.config.voiceId }
        lease.phase = 'voice-wait'
      } else if (lease.phase === 'session' && message.action === 'session.update') {
        projected = { action: 'session.update', session: { persona: lease.config.persona, instructions: lease.config.instructions, reply_language: lease.config.replyLanguage, tools: MOSS_LIVE_TOOLS } }
        lease.phase = 'session-wait'
      } else if (lease.phase === 'media' && message.action === 'media.configure') {
        projected = { action: 'media.configure', profile: 'standard', playback: 'client', input_audio: { format: 'pcm16' }, output_audio: { format: 'pcm16', sample_rate: 48000 } }
        lease.phase = 'media-wait'
      } else if (lease.phase === 'ready') projected = readyMessage(lease, message)
      else throw new Error('Unexpected event')
      if (lease.history?.client(projected) === false) throw new Error('History unavailable')
      send(lease, lease.upstream, JSON.stringify(projected))
    } catch { fail(lease) }
  }

  function readyMessage(lease, message) {
    const action = message.action
    if (action === 'mic_state' && typeof message.enabled === 'boolean') {
      lease.microphone = message.enabled
      return { action, enabled: message.enabled }
    }
    if (action === 'session.close') { lease.screen.close(); lease.microphone = false; lease.phase = 'closing'; return { action } }
    if (action === 'conversation.item.create') {
      const item = message.item
      if (!object(item) || item.type !== 'message' || item.role !== 'user' || !itemId(item.id) || lease.texts.has(item.id)
        || typeof item.content !== 'string' || !item.content.trim() || [...item.content].length > 8000 || lease.texts.size >= 4096) throw new Error('Invalid text')
      lease.texts.set(item.id, 'writing')
      return { action, item: { id: item.id, type: 'message', role: 'user', content: item.content } }
    }
    if (action === 'response.create') {
      const item = [...lease.texts].find(([key, state]) => state === 'written' && message.event_id === `reply-${key}`)
      if (!item) throw new Error('Uncorrelated response')
      lease.texts.set(item[0], 'requested')
      return { action, event_id: message.event_id, response: { instructions: `Respond to the user message with ID ${item[0]}.`, interrupt: true } }
    }
    if (action === 'response.cancel') {
      if (id(message.run_id) && message.event_id === undefined && lease.runs.has(message.run_id)) return { action, run_id: message.run_id }
      if (id(message.event_id) && message.run_id === undefined && [...lease.texts].some(([key, state]) => state === 'requested' && message.event_id === `reply-${key}`)) return { action, event_id: message.event_id }
      throw new Error('Uncorrelated cancellation')
    }
    if (['playback.chunk.completed', 'playback.completed', 'playback.stopped'].includes(action)) {
      if (!id(message.run_id) || lease.runs.get(message.run_id) !== message.turn_id) throw new Error('Uncorrelated playback')
      const out = { action, run_id: message.run_id, turn_id: message.turn_id }
      if (action === 'playback.chunk.completed') {
        if (!id(message.chunk_id)) throw new Error('Invalid chunk')
        out.chunk_id = message.chunk_id
      }
      if (action === 'playback.stopped') {
        if (!Number.isFinite(message.played_audio_ms) || message.played_audio_ms < 0 || message.played_audio_ms > 30000) throw new Error('Invalid progress')
        out.played_audio_ms = message.played_audio_ms
        if (typeof message.reason === 'string') out.reason = message.reason.slice(0, 256)
      }
      return out
    }
    throw new Error('Unsupported event')
  }

  async function bind(lease, raw) {
    if (typeof raw !== 'string' || Buffer.byteLength(raw) > 4096) throw new Error('Invalid binding')
    const body = JSON.parse(raw)
    if (!object(body) || body.kind !== 'bind' || Object.keys(body).some(key => !['kind', 'botId', 'sessionId', 'timeZone'].includes(key))
      || !id(body.botId) || (body.sessionId !== null && !id(body.sessionId))) throw new Error('Invalid binding')
    if (body.timeZone !== undefined) {
      if (typeof body.timeZone !== 'string' || body.timeZone.length > 128) throw new Error('Invalid time zone')
      new Intl.DateTimeFormat('en', { timeZone: body.timeZone }).format(0)
      lease.timeZone = body.timeZone
    }
    await rt.load()
    if (!valid(lease)) throw new Error('Invalid lease')
    const chatId = rt.chatOf?.(body.botId)
    if (rt.botOf?.(body.botId) === undefined || !id(chatId) || rt.chatOwners?.get(chatId) !== body.botId) throw new Error('Not a current own-chat')
    lease.botId = body.botId
    lease.chatId = chatId
    lease.config = hostConfig(rt, body.botId)
    lease.configKey = JSON.stringify(lease.config)
    const saved = resumable.get(lease.peer.id)
    lease.requestedId = body.sessionId
    if (body.sessionId && (!saved || saved.until < Date.now() || saved.botId !== body.botId || saved.chatId !== chatId
      || saved.configKey !== lease.configKey || saved.sessionId !== body.sessionId)) throw new Error('Unowned session')
    if (body.sessionId) {
      clearTimeout(saved.timer)
      resumable.delete(lease.peer.id)
      lease.taskSession = saved.taskSession
    } else removeSaved(lease.peer.id)
    if (body.sessionId) await saved.historyReady
    if (!valid(lease)) throw new Error('Invalid lease')
    const credentials = serviceOf(ctx, 'credentials')
    const credential = await hostCredential(rt, credentials)
    if (!valid(lease) || typeof credential?.value !== 'string' || !credential.value.trim()) throw new Error('No credential')
    if (typeof rt.openMossLiveHistory !== 'function') throw new Error('History unavailable')
    lease.history = rt.openMossLiveHistory({ botId: lease.botId, chatSessionId: lease.chatId, sessionId: body.sessionId,
      config: lease.config, timeZone: lease.timeZone, ...(body.sessionId && saved.callId ? { callId: saved.callId } : {}), onError: () => fail(lease) })
    lease.toolState = body.sessionId && saved.toolState ? saved.toolState : new Map()
    lease.tools = createMossLiveTools({ rt, botId: lease.botId, state: lease.toolState, valid: () => valid(lease) && lease.phase === 'ready',
      send: value => send(lease, lease.upstream, JSON.stringify(value)) })
    lease.screen = createMossLiveScreenRelay({ valid: () => valid(lease) && lease.phase === 'ready',
      upstream: value => send(lease, lease.upstream, value instanceof Uint8Array ? value : JSON.stringify(value)),
      local: value => send(lease, lease.transport, JSON.stringify(value)) })
    lease.visual = createMossLiveVisualPolicy({ instructions: lease.config.instructions,
      valid: () => valid(lease) && lease.phase === 'ready',
      send: value => send(lease, lease.upstream, JSON.stringify(value)),
      local: value => send(lease, lease.transport, JSON.stringify(value)),
      onFailure: () => {},
    })
    const upstream = await (options.openUpstream ?? ((url, init) => openUpstream(url, init, options.loadUpstreamSocket)))(URL, { headers: { authorization: `Bearer ${credential.value}` }, signal: lease.abort.signal })
    if (!valid(lease)) { closeSocket(upstream); return }
    lease.upstream = upstream
    if (upstream?.readyState !== 1) throw new Error('Upstream not open')
    upstream.binaryType = 'arraybuffer'
    listen(lease, upstream, 'message', event => upstreamMessage(lease, event))
    listen(lease, upstream, 'error', () => lease.mossId && !lease.ended ? upstreamClosed(lease) : lease.ended ? upstreamClosed(lease) : fail(lease))
    listen(lease, upstream, 'close', () => upstreamClosed(lease))
    lease.phase = 'attach'
    send(lease, lease.transport, JSON.stringify({ kind: 'bound', config: lease.config }))
  }

  const upgrade = async (request, socket, head) => {
    let admission
    const reject = () => {
      try { socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n') } catch { /* already closed */ }
      socket.destroy()
      void Promise.resolve().then(() => admission?.release?.()).catch(() => {})
    }
    try {
      if (!supported() || rt.readOnly?.() !== undefined) { reject(); return }
      const connection = serviceOf(ctx, 'connection')
      admission = typeof connection.admitConnection === 'function' ? connection.admitConnection(request) : connection.admit(request)
      const peer = admission?.peer
      if (peer?.principal?.kind !== 'owner' || peer.id !== connection.browserPeer.id || peer.signal?.aborted !== false || leases.has(peer.id)) { reject(); return }
      const lease = { peer, release: admission.release, tcp: socket, raw: null, transport: null, upstream: null, closed: false,
        phase: 'bind', taskGeneration, microphone: false, ended: false, texts: new Map(), runs: new Map(), listeners: [], abort: new AbortController() }
      leases.set(peer.id, lease)
      lease.peerAbort = () => finish(lease)
      peer.signal.addEventListener('abort', lease.peerAbort, { once: true })
      lease.deadline = setTimeout(() => fail(lease), DEADLINE_MS)
      lease.deadline.unref?.()
      lease.guard = setInterval(() => {
        void Promise.resolve().then(() => rt.refresh?.()).then(() => {
          if (!valid(lease)) fail(lease)
          else if (lease.draining && lease.transport.bufferedAmount === 0) finish(lease)
        }).catch(() => fail(lease))
      }, 250)
      lease.guard.unref?.()
      try {
        serverPromise ??= options.WebSocketServer ? Promise.resolve(new options.WebSocketServer({ noServer: true, maxPayload: MOSS_LIVE_MAX_WIRE }))
          : import('ws').then(({ WebSocketServer }) => new WebSocketServer({ noServer: true, maxPayload: MOSS_LIVE_MAX_WIRE }))
        const server = await serverPromise
        if (!valid(lease)) { reject(); finish(lease); return }
        server.handleUpgrade(request, socket, head, raw => {
          if (!valid(lease)) { closeSocket(raw); finish(lease); return }
          lease.raw = raw
          try {
            lease.transport = (options.createTransport ?? createMossLiveTransport)(raw)
            listen(lease, lease.transport, 'message', event => rendererMessage(lease, event))
            listen(lease, lease.transport, 'error', () => fail(lease))
            listen(lease, lease.transport, 'close', () => finish(lease, true))
          } catch { fail(lease) }
        })
      } catch { finish(lease); reject() }
    } catch { reject() }
  }
  ctx.effect(() => {
    const webServer = serviceOf(ctx, 'webServer')
    const unmount = typeof webServer?.registerUpgrade === 'function' ? webServer.registerUpgrade({ path: PATH, handler: upgrade }) : undefined
    const offSaved = rt.onSaved?.(checkLeases)
    const offAdopted = rt.onAdopted?.(() => { taskGeneration++; checkLeases() })
    const offReleased = rt.onSessionReleased?.(id => { for (const lease of leases.values()) if (lease.chatId === id) finish(lease) })
    return async () => {
      disposed = true
      unmount?.()
      offSaved?.()
      offAdopted?.()
      offReleased?.()
      for (const lease of leases.values()) finish(lease)
      for (const peerId of resumable.keys()) removeSaved(peerId)
      try { (await serverPromise)?.close() } catch { /* failed lazy import */ }
    }
  }, 'ds-bot: realtime voice host')
}
