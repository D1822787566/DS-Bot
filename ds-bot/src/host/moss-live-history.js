import { randomUUID } from 'node:crypto'
import { MossLiveSession } from '../shared/moss-live/session.js'
import { MOSS_LIVE_MAX_FRAME } from '../shared/moss-live/transport.js'

const id = value => typeof value === 'string' && value.length > 0 && value.length <= 256
const fingerprint = row => JSON.stringify([row.role, row.text, row.stable, row.interrupted])
const keyOf = row => JSON.stringify([row.callId, row.id])
const validTimeZone = value => {
  if (value === undefined) return true
  if (typeof value !== 'string' || value.length > 100 || !/^[A-Za-z][A-Za-z0-9_./+-]*$/.test(value)) return false
  try { new Intl.DateTimeFormat('en', { timeZone: value }); return true } catch { return false }
}
const serverActions = new Set(['session_attached', 'voice_changed', 'session.updated', 'media.configured', 'session.closed', 'error',
  'input.speech.started', 'input.transcript.updated', 'input.transcript.done', 'input.transcript.revised',
  'response.created', 'output.transcript.updated', 'output.transcript.done', 'response.interrupted',
  'response.audio.context', 'response.audio.done', 'response.audio.stop', 'response.ended', 'conversation.item.created'])

// This observer is host-only. It does not execute the mirror's network, audio,
// delegation or prompt effects, and never accepts renderer transcript rows.
export function install(rt, options = {}) {
  const limits = { maxRows: 512, maxTextBytes: 64 * 1024, maxCallTextBytes: 1024 * 1024, maxQueuedBytes: 1024 * 1024,
    maxAudioQueuedBytes: 30 * 48000 * 2, maxCalls: 64, ...options }
  for (const value of Object.values(limits)) if (!Number.isSafeInteger(value) || value < 1) throw new TypeError('Invalid history limits')
  const books = new Map()
  const calls = new Map()
  const listeners = new Set()
  const active = new Set()
  let generation = randomUUID()
  rt.onAdopted?.(() => {
    generation = randomUUID()
    const revoked = [...active]
    for (const fail of revoked) fail()
    books.clear(); calls.clear()
  })
  const chatOf = botId => { try { return rt.chatOf?.(botId) } catch { return undefined } }
  const scope = (botId, chatSessionId) => {
    try {
      return rt.readOnly?.() === undefined && typeof rt.readOnly === 'function' && rt.botOf?.(botId) !== undefined
        && id(chatSessionId) && chatOf(botId) === chatSessionId && rt.chatOwners?.get(chatSessionId) === botId
    } catch { return false }
  }
  const validRow = (row, botId) => row?.source === 'moss-live-host' && row.botId === botId
    && id(row.chatSessionId) && id(row.mossSessionId) && id(row.callId)
    && typeof row.id === 'string' && row.id.length > 0 && row.id.length <= 2048
    && Number.isSafeInteger(row.seq) && row.seq > 0 && Number.isSafeInteger(row.version) && row.version > 0
    && ['user', 'assistant'].includes(row.role) && typeof row.text === 'string'
    && Buffer.byteLength(row.text) <= limits.maxTextBytes && typeof row.stable === 'boolean'
    && validTimeZone(row.timeZone)
    && typeof row.interrupted === 'boolean' && Number.isSafeInteger(row.receivedAt) && row.receivedAt >= 0
  const load = botId => {
    let book = books.get(botId)
    if (!book) {
      if (!id(botId) || !rt.ledger) throw new Error('History unavailable')
      book = { name: `voice-${botId}`, rows: new Map(), tail: Promise.resolve(), version: 0, pending: 0 }
      for (const row of rt.ledger.records(book.name)) {
        if (!validRow(row, botId) || !rt.ledger.isPersisted(book.name, row)) continue
        const key = keyOf(row); const previous = book.rows.get(key)
        if (row.version !== (previous?.version ?? 0) + 1 || (previous && (row.seq <= previous.seq
          || row.chatSessionId !== previous.chatSessionId || row.mossSessionId !== previous.mossSessionId || row.role !== previous.role))) continue
        book.rows.set(key, { ...row })
      }
      book.version = rt.ledger.lastSeq(book.name)
      books.set(botId, book)
    }
    return book
  }
  rt.mossLiveHistoryVersion = botId => {
    const book = books.get(botId)
    const chat = chatOf(botId)
    if (!book || book.pending > 0 || !scope(botId, chat)) return undefined
    return JSON.stringify([generation, chat, book.version])
  }
  rt.mossLiveMemorySourceCurrent = source => {
    if (typeof source === 'string' && source.startsWith('voice-evidence:')) {
      if (source.length > 512 * 1024) return false
      try {
        const encoded = source.slice(15)
        if (!/^[A-Za-z0-9_-]+$/.test(encoded)) return false
        const bytes = Buffer.from(encoded, 'base64url')
        if (bytes.toString('base64url') !== encoded) return false
        const evidence = JSON.parse(bytes.toString('utf8'))
        const book = books.get(evidence?.botId)
        if (!book || book.pending > 0 || !scope(evidence.botId, chatOf(evidence.botId))
          || !Array.isArray(evidence.rows) || evidence.rows.length < 1 || evidence.rows.length > 128) return false
        return evidence.rows.every(reference => {
          if (!id(reference?.callId) || typeof reference.id !== 'string' || reference.id.length > 2048
            || !Number.isSafeInteger(reference.version) || reference.version < 1) return false
          const row = book.rows.get(keyOf(reference))
          return row?.stable === true && row.role === 'user' && row.version === reference.version
        })
      } catch { return false }
    }
    if (typeof source !== 'string' || !source.startsWith('voice ')) return true
    const match = /^voice (.+?) \/ call (.+?) \/ row (.+) v([1-9]\d*)$/.exec(source)
    if (!match) return false
    const [, botId, callId, rowId, version] = match
    const book = books.get(botId)
    if (!book || book.pending > 0 || !scope(botId, chatOf(botId))) return false
    const row = book.rows.get(keyOf({ callId, id: rowId }))
    return row?.stable === true && row.version === Number(version)
  }
  rt.mossLiveHistoryRows = (botId, { chatSessionId, limit = 512 } = {}) => {
    if (!scope(botId, chatOf(botId))) return []
    const rows = [...load(botId).rows.values()].filter(row => chatSessionId === undefined || row.chatSessionId === chatSessionId).sort((a, b) => a.seq - b.seq)
    const count = Math.max(0, Math.min(4096, Number.isSafeInteger(limit) ? limit : 512))
    return count === 0 ? [] : rows.slice(-count).map(row => ({ ...row }))
  }
  rt.mossLiveHistoryPage = (botId, { afterSeq = 0, limit = 512, chatSessionId } = {}) => {
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 4096) throw new TypeError('Invalid history page')
    if (!scope(botId, chatOf(botId))) return { rows: [], more: false }
    const rows = [...load(botId).rows.values()].filter(row => row.seq > afterSeq
      && (chatSessionId === undefined || row.chatSessionId === chatSessionId)).sort((a, b) => a.seq - b.seq)
    return { rows: rows.slice(0, limit).map(row => ({ ...row })), more: rows.length > limit }
  }
  rt.onMossLiveHistoryDurable = listener => {
    if (typeof listener !== 'function') throw new TypeError('History listener required')
    listeners.add(listener); return () => listeners.delete(listener)
  }
  rt.openMossLiveHistory = ({ botId, chatSessionId, sessionId = null, config, callId = randomUUID(), timeZone, onError }) => {
    if (!scope(botId, chatSessionId) || !id(callId) || !validTimeZone(timeZone) || (sessionId !== null && !id(sessionId)) || config?.botId !== botId) throw new Error('Invalid history binding')
    const book = load(botId)
    const callGeneration = generation
    let call = calls.get(callId)
    if (call && (call.active || call.botId !== botId || call.chatSessionId !== chatSessionId || call.sessionId !== sessionId
      || call.configKey !== JSON.stringify(config) || call.timeZone !== timeZone || call.failed || call.revoked || call.observerFailed)) throw new Error('Invalid history resume')
    if (!call) {
      if (calls.size >= limits.maxCalls) {
        const oldest = [...calls].find(([, value]) => !value.active && value.queuedBytes === 0)
        if (!oldest) throw new Error('History observer limit')
        calls.delete(oldest[0])
      }
      const previous = [...book.rows.values()].filter(row => row.callId === callId)
      if (previous.some(row => row.chatSessionId !== chatSessionId || row.mossSessionId !== sessionId || row.timeZone !== timeZone)) throw new Error('Invalid history resume')
      call = { botId, chatSessionId, sessionId, timeZone, configKey: JSON.stringify(config), live: new MossLiveSession(config),
        accepted: new Map(previous.map(row => [row.id, row])), observed: new Map(), typed: new Map(), queuedBytes: 0,
        firstReceived: new Map(previous.map(row => [row.id, row.receivedAt])),
        restored: previous, frozen: new Set(previous.filter(row => row.role === 'assistant').map(row => row.id)), active: false }
      calls.set(callId, call)
    }
    const { epoch } = call.live.open({ resume: call.live.snapshot().sessionId !== null })
    call.active = true
    let closed = false
    const current = () => {
      if (generation !== callGeneration || !scope(botId, chatSessionId)) call.revoked = true
      return !closed && !call.revoked
    }
    const audioChunks = new Map()
    let audioBytes = 0
    let observerError
    const stop = () => { if (closed) return; closed = true; call.active = false; call.live.disconnect(epoch); audioChunks.clear(); audioBytes = 0; active.delete(fail) }
    const fail = () => {
      if (closed) return
      observerError = 'history-unavailable'; call.observerFailed = true; book.version += 1; stop()
      try { onError?.() } catch { /* observer isolation */ }
    }
    active.add(fail)
    const effects = output => {
      for (const item of output.audio) {
        if (item.type === 'flush') {
          for (const [key, chunk] of audioChunks) if (chunk.runId === item.runId) { audioBytes -= chunk.bytes; audioChunks.delete(key) }
        } else if (item.type === 'audio') {
          const bytes = item.audio.byteLength
          if (audioBytes + bytes > limits.maxAudioQueuedBytes) { fail(); return }
          audioChunks.set(JSON.stringify([item.runId, item.turnId, item.chunkId]), { runId: item.runId, bytes }); audioBytes += bytes
        }
      }
      for (const item of output.messages) if (item.action === 'playback.chunk.completed') {
        const key = JSON.stringify([item.run_id, item.turn_id, item.chunk_id]); const chunk = audioChunks.get(key)
        if (chunk) { audioBytes -= chunk.bytes; audioChunks.delete(key) }
      }
    }
    const enqueue = row => {
      const previous = call.accepted.get(row.id)
      if (previous && fingerprint(previous) === fingerprint(row)) return
      const next = { source: 'moss-live-host', botId, chatSessionId, mossSessionId: call.sessionId, callId,
        id: row.id, version: (previous?.version ?? 0) + 1, role: row.role, text: row.text,
        stable: row.stable, interrupted: row.interrupted, receivedAt: previous?.receivedAt ?? call.firstReceived.get(row.id) ?? Date.now(),
        ...(call.timeZone === undefined ? {} : { timeZone: call.timeZone }) }
      const bytes = Buffer.byteLength(JSON.stringify(next))
      if (call.queuedBytes + bytes > limits.maxQueuedBytes) { fail(); return }
      call.accepted.set(row.id, next); call.queuedBytes += bytes; book.version += 1; book.pending += 1
      const task = book.tail.then(async () => {
        let notice
        try {
          if (generation !== callGeneration || !scope(botId, chatSessionId)) call.revoked = true
          if (call.revoked || call.failed) return
          const record = { seq: rt.ledger.lastSeq(book.name) + 1, ...next }
          rt.ledger.append(book.name, record)
          await rt.ledger.flush(book.name)
          if (generation !== callGeneration) return
          if (!rt.ledger.isPersisted(book.name, record)) throw new Error('History persistence unavailable')
          book.rows.set(keyOf(record), record); book.version += 1
          notice = { botId, seq: record.seq, callId }
        } catch (error) { call.failed = error; fail(); throw error }
        finally { call.queuedBytes -= bytes; book.pending -= 1 }
        if (notice) for (const listener of listeners) {
          try { listener(notice) } catch { /* observer isolation */ }
        }
      })
      book.tail = task.catch(() => {})
    }
    const collect = partial => {
      const rows = call.live.snapshot().transcripts
      if (new Set([...call.accepted.keys(), ...rows.map(row => row.id)]).size > limits.maxRows
        || rows.some(row => row.id.length > 2048 || Buffer.byteLength(row.text) > limits.maxTextBytes || Buffer.byteLength(row.generatedText ?? '') > limits.maxTextBytes)
        || rows.reduce((sum, row) => sum + Buffer.byteLength(row.text) + Buffer.byteLength(row.generatedText ?? ''), 0)
          + [...call.typed.values()].reduce((sum, text) => sum + Buffer.byteLength(text), 0) > limits.maxCallTextBytes) { fail(); return }
      for (const row of rows) {
        if (!call.firstReceived.has(row.id)) call.firstReceived.set(row.id, Date.now())
        const signature = fingerprint(row)
        if (call.observed.get(row.id) !== signature) { call.observed.set(row.id, signature); book.version += 1 }
        if (call.frozen.has(row.id) || (!row.text && !call.accepted.has(row.id))) continue
        if (row.stable || partial) enqueue(row)
      }
    }
    const observe = fn => {
      if (!current()) { if (!closed) fail(); return false }
      try { fn(); if (!closed) collect(false) } catch { fail() }
      return !closed
    }
    const flush = async () => {
      if (current()) collect(true)
      else if (!closed) stop()
      await book.tail
      if (call.failed) throw call.failed
    }
    return Object.freeze({ callId,
      get closed() { return closed },
      get error() { return observerError },
      server(message) {
        return observe(() => {
          if (!serverActions.has(message?.action)) return
          if (Buffer.byteLength(JSON.stringify(message)) > limits.maxTextBytes + 4096) { fail(); return }
          if (message.action === 'session_attached') {
            const assigned = message.data?.session_id
            if (!id(assigned) || (call.sessionId !== null && assigned !== call.sessionId)) { fail(); return }
            call.sessionId = assigned
          }
          const echo = message.action === 'conversation.item.created' ? message.data?.item : null
          if (echo) {
            const pending = call.typed.get(echo.id)
            if (!pending || echo.type !== 'message' || echo.role !== 'user' || (echo.content !== undefined && echo.content !== pending)) return
            call.typed.delete(echo.id)
            enqueue({ id: `typed:${echo.id}`, role: 'user', text: pending, stable: true, interrupted: false })
          }
          effects(call.live.receive(epoch, message))
          if (call.live.snapshot().state === 'ready' && call.restored.length) {
            for (const row of call.restored) {
              if (row.role !== 'user' || !row.id.startsWith('input:')) continue
              const turn = JSON.parse(row.id.slice(6))
              call.live.receive(epoch, { action: row.stable ? 'input.transcript.done' : 'input.transcript.updated', data: { turn, text: row.text } })
            }
            call.restored = []
          }
        })
      },
      audio(bytes) {
        return observe(() => {
          if (!(bytes instanceof Uint8Array) || !bytes.byteLength || bytes.byteLength % 2 || bytes.byteLength > MOSS_LIVE_MAX_FRAME
            || audioBytes + bytes.byteLength > limits.maxAudioQueuedBytes) { fail(); return }
          effects(call.live.audio(epoch, bytes))
        })
      },
      client(message) {
        return observe(() => {
          if (message?.action === 'conversation.item.create') {
            const item = message.item
            if (item?.type !== 'message' || item.role !== 'user' || typeof item.content !== 'string'
              || Buffer.byteLength(item.content) > limits.maxTextBytes || call.typed.size + call.accepted.size >= limits.maxRows) return
            if (call.accepted.has(`typed:${item.id}`)) return
            effects(call.live.sendText({ id: item.id, text: item.content }))
            if (!call.firstReceived.has(`typed:${item.id}`)) call.firstReceived.set(`typed:${item.id}`, Date.now())
            call.typed.set(item.id, item.content)
          } else if (message?.action === 'playback.chunk.completed') {
            effects(call.live.chunkPlayed(epoch, { runId: message.run_id, turnId: message.turn_id, chunkId: message.chunk_id }))
          } else if (message?.action === 'playback.stopped') {
            effects(call.live.stopped(epoch, { runId: message.run_id, turnId: message.turn_id, playedAudioMs: message.played_audio_ms }))
          } else if (message?.action === 'response.cancel') {
            effects(call.live.cancelAnswer({ runId: message.run_id, eventId: message.event_id }))
          }
        })
      },
      flush,
      async close() { try { await flush() } finally { stop() } },
    })
  }
}
