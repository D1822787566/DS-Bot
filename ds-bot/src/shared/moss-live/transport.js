export const MOSS_LIVE_MAX_FRAME = 2 * 1024 * 1024
export const MOSS_LIVE_MAX_WIRE = 3 * 1024 * 1024

function encodeBytes(bytes) {
  let text = ''
  for (let at = 0; at < bytes.length; at += 16384) text += String.fromCharCode(...bytes.subarray(at, at + 16384))
  return btoa(text)
}

function decodeBytes(text) {
  if (!text.length || text.length % 4 || text.length > Math.ceil(MOSS_LIVE_MAX_FRAME / 3) * 4 || /[^A-Za-z0-9+/=]/.test(text)) throw new Error('invalid binary')
  const binary = atob(text)
  const bytes = Uint8Array.from(binary, char => char.charCodeAt(0))
  if (!bytes.length || bytes.length % 2 || bytes.length > MOSS_LIVE_MAX_FRAME || encodeBytes(bytes) !== text) throw new Error('invalid binary')
  return bytes.buffer
}

// DSH's public text-only contract has no physical buffer telemetry. Such a
// carrier gets protocol-window bounds only; observable raw buffers are checked
// separately. ACKs never confirm playback or authorize command retransmission.
export function createMossLiveTransport(raw, { ackTimeoutMs = 5000, maxPendingBytes = 4 * 1024 * 1024, maxPendingFrames = 128 } = {}) {
  if (raw?.readyState !== 1) throw new Error('Realtime transport is not open')
  if (![ackTimeoutMs, maxPendingBytes, maxPendingFrames].every(value => Number.isSafeInteger(value) && value > 0)) throw new TypeError('Invalid transport limits')
  const encoder = new TextEncoder()
  const target = new EventTarget()
  const pending = new Map()
  const received = []
  let closed = false
  let outgoing = 0
  let incoming = 0
  let buffered = 0
  let receiving = false
  let receivedBytes = 0
  let receivedFrames = 0
  const listeners = []
  const finish = (failed = false) => {
    if (closed) return
    closed = true
    for (const [name, listener] of listeners) raw.removeEventListener(name, listener)
    for (const item of pending.values()) clearTimeout(item.timer)
    pending.clear()
    buffered = 0
    received.length = 0
    receivedBytes = 0
    receivedFrames = 0
    try { raw.close() } catch { /* already closed */ }
    if (failed) target.dispatchEvent(new Event('error'))
    target.dispatchEvent(new Event('close'))
  }
  const fail = () => finish(true)
  const write = text => {
    if (closed || raw.readyState !== 1) throw new Error('Realtime transport is closed')
    try {
      if ('bufferedAmount' in raw) {
        const physicalBytes = raw.bufferedAmount
        if (!Number.isFinite(physicalBytes) || physicalBytes < 0 || physicalBytes + encoder.encode(text).length > maxPendingBytes) throw new Error('physical backlog exceeded')
      }
      raw.send(text)
    } catch { fail(); throw new Error('Realtime transport is unavailable') }
  }
  const listen = (name, listener) => { raw.addEventListener(name, listener); listeners.push([name, listener]) }
  listen('close', () => finish())
  listen('error', fail)
  const receive = text => {
    const frame = JSON.parse(text)
    if (!frame || frame.v !== 1 || !Number.isSafeInteger(frame.seq) || frame.seq < 1) throw new Error('invalid envelope')
    if (frame.kind === 'ack') {
      if (Object.keys(frame).length !== 3 || pending.keys().next().value !== frame.seq) throw new Error('invalid ack')
      const item = pending.get(frame.seq)
      clearTimeout(item.timer)
      buffered -= item.bytes
      pending.delete(frame.seq)
      return
    }
    if (frame.kind !== 'data' || Object.keys(frame).length !== 5 || frame.seq !== incoming + 1 || typeof frame.payload !== 'string') throw new Error('invalid sequence')
    let data
    if (frame.format === 'text') {
      if (encoder.encode(frame.payload).length > MOSS_LIVE_MAX_FRAME) throw new Error('oversize text')
      data = frame.payload
    } else if (frame.format === 'pcm16') data = decodeBytes(frame.payload)
    else throw new Error('invalid format')
    incoming = frame.seq
    target.dispatchEvent(new MessageEvent('message', { data }))
    if (!closed) write(JSON.stringify({ v: 1, kind: 'ack', seq: frame.seq }))
  }
  listen('message', event => {
    if (closed) return
    try {
      if (typeof event.data !== 'string' || event.data.length > MOSS_LIVE_MAX_WIRE) throw new Error('invalid frame')
      const bytes = encoder.encode(event.data).length
      if (bytes > MOSS_LIVE_MAX_WIRE || receivedBytes + bytes > maxPendingBytes || receivedFrames >= maxPendingFrames) throw new Error('incoming backlog exceeded')
      received.push({ text: event.data, bytes })
      receivedBytes += bytes
      receivedFrames += 1
      // A synchronous carrier or listener may reenter delivery. Drain in wire
      // order so a later frame cannot acknowledge ahead of the current one.
      if (receiving) return
      receiving = true
      try {
        while (!closed && received.length) {
          const item = received.shift()
          receive(item.text)
          if (!closed) { receivedBytes -= item.bytes; receivedFrames -= 1 }
        }
      } finally { receiving = false }
    } catch { fail() }
  })
  return {
    get readyState() { return closed ? 3 : raw.readyState },
    get bufferedAmount() { return buffered },
    addEventListener: (...args) => target.addEventListener(...args),
    removeEventListener: (...args) => target.removeEventListener(...args),
    close: () => finish(),
    send(value) {
      if (closed) throw new Error('Realtime transport is closed')
      let format, payload
      if (typeof value === 'string' && encoder.encode(value).length <= MOSS_LIVE_MAX_FRAME) { format = 'text'; payload = value }
      else if (value instanceof Uint8Array && value.byteLength > 0 && value.byteLength % 2 === 0 && value.byteLength <= MOSS_LIVE_MAX_FRAME) { format = 'pcm16'; payload = encodeBytes(value) }
      else { fail(); throw new TypeError('Invalid realtime transport frame') }
      const seq = outgoing + 1
      const text = JSON.stringify({ v: 1, kind: 'data', seq, format, payload })
      const bytes = encoder.encode(text).length
      if (!Number.isSafeInteger(seq) || bytes > MOSS_LIVE_MAX_WIRE || buffered + bytes > maxPendingBytes || pending.size >= maxPendingFrames) {
        fail(); throw new Error('Realtime transport backlog exceeded')
      }
      outgoing = seq
      const timer = setTimeout(fail, ackTimeoutMs)
      timer.unref?.()
      pending.set(seq, { bytes, timer })
      buffered += bytes
      write(text)
    },
  }
}
