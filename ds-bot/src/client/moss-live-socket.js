import { createMossLiveTransport } from '../shared/moss-live/transport.js'

export const MOSS_LIVE_PATH = '/api/bot/speech-live'

export function openLocalMossLiveSocket(baseUrl = globalThis.document?.baseURI) {
  const url = new URL('api/bot/speech-live', baseUrl)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Realtime requires a local web connection')
  if (globalThis.location?.origin && url.origin !== globalThis.location.origin) throw new Error('Realtime requires the current host')
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  return new globalThis.WebSocket(url.href)
}

const canonical = value => {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]))
  return value
}

export function createMossLiveSocketFactory({ config, openRawSocket = () => openLocalMossLiveSocket(), timeoutMs = 10000, createTransport = createMossLiveTransport,
  getTimeZone = () => globalThis.Intl?.DateTimeFormat().resolvedOptions().timeZone } = {}) {
  const expected = JSON.stringify(canonical(config))
  return ({ botId, sessionId = null, signal } = {}) => new Promise((resolve, reject) => {
    let raw, socket, done = false
    const cleanup = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', failed)
      raw?.removeEventListener('open', opened)
      raw?.removeEventListener('error', failed)
      raw?.removeEventListener('close', failed)
      socket?.removeEventListener('message', bound)
      socket?.removeEventListener('error', failed)
      socket?.removeEventListener('close', failed)
    }
    const failed = () => {
      if (done) return
      done = true
      cleanup()
      try { socket ? socket.close() : raw?.close() } catch { /* already closed */ }
      reject(new Error('Realtime connection is unavailable'))
    }
    const bound = event => {
      try {
        const message = JSON.parse(event.data)
        if (message?.kind !== 'bound' || JSON.stringify(canonical(message.config)) !== expected) { failed(); return }
        done = true
        cleanup()
        resolve(socket)
      } catch { failed() }
    }
    const opened = () => {
      if (done) return
      try {
        if (!Number.isFinite(raw.bufferedAmount) || raw.bufferedAmount < 0) throw new Error('Unobservable socket backlog')
        socket = createTransport(raw)
        socket.addEventListener('message', bound)
        socket.addEventListener('error', failed)
        socket.addEventListener('close', failed)
        let timeZone
        try { timeZone = getTimeZone() } catch { /* unknown device time zone */ }
        socket.send(JSON.stringify({ kind: 'bind', botId, sessionId, ...(timeZone ? { timeZone } : {}) }))
      } catch { failed() }
    }
    const timer = setTimeout(failed, timeoutMs)
    timer.unref?.()
    signal?.addEventListener('abort', failed, { once: true })
    if (signal?.aborted || botId !== config?.botId) { failed(); return }
    try {
      raw = openRawSocket(MOSS_LIVE_PATH)
      raw.addEventListener('error', failed)
      raw.addEventListener('close', failed)
      if (raw.readyState === 1) opened()
      else raw.addEventListener('open', opened, { once: true })
    } catch { failed() }
  })
}
