import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import { createMossLiveTransport, MOSS_LIVE_MAX_FRAME, MOSS_LIVE_MAX_WIRE } from '../src/shared/moss-live/transport.js'

class Socket extends EventTarget {
  readyState = 1
  sent = []
  send(data) { this.sent.push(data); queueMicrotask(() => this.peer?.emit(data)) }
  emit(data) { this.dispatchEvent(new MessageEvent('message', { data })) }
  close() { this.readyState = 3; this.dispatchEvent(new Event('close')) }
}
const pair = (t, options) => {
  const a = new Socket(), b = new Socket()
  a.peer = b; b.peer = a
  const left = createMossLiveTransport(a, options), right = createMossLiveTransport(b, options)
  t.after(() => { left.close(); right.close() })
  return { a, b, left, right }
}
const tick = () => new Promise(resolve => setImmediate(resolve))
const dataFrame = (seq, payload, format = 'text') => JSON.stringify({ v: 1, kind: 'data', seq, format, payload })
const ackFrame = seq => JSON.stringify({ v: 1, kind: 'ack', seq })

test('importing the shared adapter does not require browser media globals', () => {
  const source = `delete globalThis.TextEncoder; await import(${JSON.stringify(new URL('../src/shared/moss-live/transport.js', import.meta.url).href)})`
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', source], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
})

for (const [label, amount] of [
  ['1 GiB', 1024 * 1024 * 1024],
  ['negative', -1],
  ['NaN', NaN],
  ['infinite', Infinity],
  ['missing value on an exposed property', undefined],
]) {
  for (const kind of ['data', 'ack']) {
    test(`${kind} fails closed before writing to a physical buffer that is ${label}`, t => {
      const raw = new Socket()
      raw.bufferedAmount = amount
      const channel = createMossLiveTransport(raw)
      t.after(() => channel.close())
      if (kind === 'data') assert.throws(() => channel.send('one'), /transport/i)
      else raw.emit(dataFrame(1, 'one'))
      assert.equal(channel.readyState, 3)
      assert.equal(raw.sent.length, 0, 'neither data nor ACK may bypass physical backpressure')
      assert.equal(channel.bufferedAmount, 0)
    })
  }
}

test('physical data credit counts the complete UTF-8 envelope and accepts the exact bound', t => {
  const raw = new Socket()
  const payload = '界\n'
  const bytes = Buffer.byteLength(dataFrame(1, payload))
  const limit = bytes + 100
  raw.bufferedAmount = 100
  const channel = createMossLiveTransport(raw, { maxPendingBytes: limit })
  t.after(() => channel.close())
  channel.send(payload)
  assert.equal(raw.sent.length, 1)
  raw.emit(ackFrame(1))
  raw.bufferedAmount = 101
  assert.throws(() => channel.send(payload), /transport/i)
  assert.equal(raw.sent.length, 1, 'a single byte beyond the physical limit closes before send')
  assert.equal(channel.readyState, 3)
})

test('physical ACK credit includes its envelope and is checked again after message delivery', t => {
  const raw = new Socket()
  const limit = 200
  raw.bufferedAmount = 0
  const channel = createMossLiveTransport(raw, { maxPendingBytes: limit })
  t.after(() => channel.close())
  channel.addEventListener('message', event => {
    raw.bufferedAmount = limit - Buffer.byteLength(ackFrame(event.data === 'one' ? 1 : 2)) + (event.data === 'one' ? 0 : 1)
  })
  raw.emit(dataFrame(1, 'one'))
  assert.equal(raw.sent.length, 1)
  assert.equal(channel.readyState, 1)
  raw.emit(dataFrame(2, 'two'))
  assert.equal(raw.sent.length, 1, 'the second ACK is blocked after synchronous consumer output fills the raw buffer')
  assert.equal(channel.readyState, 3)
})

test('a text-only carrier without physical buffer telemetry keeps the logical window', t => {
  const raw = new Socket()
  assert.equal('bufferedAmount' in raw, false)
  const channel = createMossLiveTransport(raw)
  t.after(() => channel.close())
  channel.send('one')
  assert.ok(channel.bufferedAmount > 0)
  raw.emit(ackFrame(1))
  assert.equal(channel.bufferedAmount, 0)
  assert.equal(channel.readyState, 1)
})

test('text-only carrier preserves ordered JSON and PCM bytes and acknowledges delivery, not playback', async t => {
  const h = pair(t)
  const seen = []
  h.right.addEventListener('message', event => seen.push(event.data))
  h.left.send('{"action":"mic_state","enabled":true}')
  h.left.send(new Uint8Array([0, 255, 128, 1]))
  assert.ok(h.left.bufferedAmount > 0)
  await tick()
  assert.equal(seen[0], '{"action":"mic_state","enabled":true}')
  assert.deepEqual(new Uint8Array(seen[1]), new Uint8Array([0, 255, 128, 1]))
  assert.equal(h.left.bufferedAmount, 0)
  assert.ok(h.a.sent.every(frame => typeof frame === 'string'))
  assert.equal(h.a.sent.some(frame => frame.includes('playback.completed')), false)
})

test('unacknowledged frames have bounded bytes and count; no retry is invented', async t => {
  const raw = new Socket()
  const channel = createMossLiveTransport(raw, { maxPendingFrames: 1 })
  t.after(() => channel.close())
  channel.send('one')
  assert.throws(() => channel.send('two'), /transport/i)
  assert.equal(channel.readyState, 3)
  assert.equal(raw.sent.length, 1)
  assert.equal(channel.bufferedAmount, 0)
})

for (const frame of [
  { v: 1, kind: 'data', seq: 2, format: 'text', payload: 'gap' },
  { v: 1, kind: 'data', seq: 1, format: 'pcm16', payload: '!!!' },
  { v: 1, kind: 'data', seq: 1, format: 'pcm16', payload: 'AAF=' },
  { v: 1, kind: 'data', seq: 1, format: 'unknown', payload: '' },
  { v: 1, kind: 'ack', seq: 1 },
  { v: 1, kind: 'data', seq: 1, format: 'text', payload: '', secret: 'not-allowed' },
]) {
  test(`malformed envelope fails closed: ${frame.kind}/${frame.format ?? frame.seq}`, t => {
    const h = pair(t)
    let messages = 0
    h.left.addEventListener('message', () => { messages += 1 })
    h.a.emit(JSON.stringify(frame))
    assert.equal(h.left.readyState, 3)
    assert.equal(messages, 0)
  })
}

test('ACK deadline closes without retransmitting an uncertain response', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const raw = new Socket()
  const channel = createMossLiveTransport(raw, { ackTimeoutMs: 10 })
  t.after(() => channel.close())
  channel.send('{"action":"response.create"}')
  t.mock.timers.tick(10)
  assert.equal(channel.readyState, 3)
  assert.equal(raw.sent.length, 1)
})

test('repeated close and late frames never resurrect a closed transport', t => {
  const h = pair(t)
  let closes = 0
  h.left.addEventListener('close', () => { closes += 1 })
  h.left.close(); h.left.close()
  h.a.emit(JSON.stringify({ v: 1, kind: 'data', seq: 1, format: 'text', payload: 'late' }))
  assert.equal(closes, 1)
  assert.throws(() => h.left.send('late'), /transport/i)
})

test('a full 2 MiB PCM frame survives base64 validation without recursion overflow', async t => {
  const h = pair(t)
  const audio = new Uint8Array(MOSS_LIVE_MAX_FRAME)
  audio[0] = 255; audio[audio.length - 1] = 128
  const seen = []
  h.right.addEventListener('message', event => seen.push(event.data))
  h.left.send(audio)
  await tick()
  assert.equal(h.right.readyState, 1)
  assert.equal(seen.length, 1)
  assert.deepEqual(new Uint8Array(seen[0]), audio)
  assert.equal(h.left.bufferedAmount, 0)
})

test('inbound wire limits count UTF-8 bytes rather than UTF-16 code units', t => {
  const h = pair(t)
  let messages = 0
  h.left.addEventListener('message', () => { messages += 1 })
  const wire = ' '.repeat(MOSS_LIVE_MAX_FRAME) + dataFrame(1, '界'.repeat(400000))
  assert.ok(wire.length < MOSS_LIVE_MAX_WIRE)
  assert.ok(Buffer.byteLength(wire) > MOSS_LIVE_MAX_WIRE)
  h.a.emit(wire)
  assert.equal(h.left.readyState, 3)
  assert.equal(messages, 0)
  assert.equal(h.a.sent.length, 0, 'oversize wire is never acknowledged')
})

test('pending byte limits include UTF-8, escaping and envelope overhead; ACK releases exact credit', t => {
  const raw = new Socket()
  const payload = '界\n'
  const bytes = Buffer.byteLength(dataFrame(1, payload))
  const channel = createMossLiveTransport(raw, { maxPendingBytes: bytes, maxPendingFrames: 4 })
  t.after(() => channel.close())
  channel.send(payload)
  assert.equal(channel.bufferedAmount, bytes)
  raw.emit(ackFrame(1))
  assert.equal(channel.bufferedAmount, 0)
  channel.send(payload)
  assert.equal(channel.bufferedAmount, bytes)
  assert.throws(() => channel.send(payload), /backlog/)
  assert.equal(raw.sent.length, 2)
  assert.equal(channel.readyState, 3)
  assert.equal(channel.bufferedAmount, 0)
})

for (const bytes of [new Uint8Array(), new Uint8Array([1])]) {
  test(`outgoing PCM rejects ${bytes.length} byte frames`, t => {
    const raw = new Socket()
    const channel = createMossLiveTransport(raw)
    t.after(() => channel.close())
    assert.throws(() => channel.send(bytes), /frame/)
    assert.equal(channel.readyState, 3)
    assert.equal(raw.sent.length, 0)
  })
  test(`incoming PCM rejects ${bytes.length} byte frames`, t => {
    const h = pair(t)
    let messages = 0
    h.left.addEventListener('message', () => { messages += 1 })
    h.a.emit(dataFrame(1, Buffer.from(bytes).toString('base64'), 'pcm16'))
    assert.equal(h.left.readyState, 3)
    assert.equal(messages, 0)
    assert.equal(h.a.sent.length, 0)
  })
}

test('a PCM subarray is copied at send time and keeps its byte order', async t => {
  const h = pair(t)
  const backing = new Uint8Array([9, 0, 255, 128, 1, 9])
  const seen = []
  h.right.addEventListener('message', event => seen.push(event.data))
  h.left.send(backing.subarray(1, 5))
  backing.fill(42)
  await tick()
  assert.deepEqual(new Uint8Array(seen[0]), new Uint8Array([0, 255, 128, 1]))
})

test('synchronously reentrant delivery preserves PCM/text order and ACKs each original sequence', t => {
  const raw = new Socket()
  const channel = createMossLiveTransport(raw)
  t.after(() => channel.close())
  const seen = []
  channel.addEventListener('message', event => {
    seen.push(event.data)
    if (event.data === 'first') raw.emit(dataFrame(2, 'AP8=', 'pcm16'))
  })
  raw.emit(dataFrame(1, 'first'))
  assert.equal(seen[0], 'first')
  assert.deepEqual(new Uint8Array(seen[1]), new Uint8Array([0, 255]))
  assert.deepEqual(raw.sent.map(text => JSON.parse(text).seq), [1, 2])
})

for (const limit of ['bytes', 'frames']) {
  test(`reentrant reception cannot exceed the pending ${limit} limit`, t => {
    const raw = new Socket()
    const channel = createMossLiveTransport(raw, limit === 'frames'
      ? { maxPendingFrames: 2 }
      : { maxPendingBytes: Buffer.byteLength(dataFrame(1, 'one')) * 2 })
    t.after(() => channel.close())
    const seen = []
    channel.addEventListener('message', event => {
      seen.push(event.data)
      if (event.data === 'one') {
        raw.emit(dataFrame(2, 'two'))
        raw.emit(dataFrame(3, 'end'))
      }
    })
    raw.emit(dataFrame(1, 'one'))
    assert.equal(channel.readyState, 3)
    assert.deepEqual(seen, ['one'])
    assert.equal(raw.sent.length, 0, 'overflow closes before acknowledging uncertain receipt')
    assert.equal(channel.bufferedAmount, 0)
  })
}

for (const [label, acks, closed] of [
  ['out-of-order', [2], true],
  ['duplicate', [1, 1], true],
  ['ordered', [1, 2], false],
]) {
  test(`${label} ACKs remain owned by the oldest pending sequence`, t => {
    const raw = new Socket()
    const channel = createMossLiveTransport(raw)
    t.after(() => channel.close())
    channel.send('one'); channel.send('two')
    for (const seq of acks) raw.emit(ackFrame(seq))
    assert.equal(channel.readyState, closed ? 3 : 1)
    assert.equal(channel.bufferedAmount, 0)
    assert.equal(raw.sent.length, 2, 'ACK processing never retransmits')
  })
}

test('an earlier ACK cancels only its own deadline and does not extend later frames', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const raw = new Socket()
  const channel = createMossLiveTransport(raw, { ackTimeoutMs: 100 })
  t.after(() => channel.close())
  channel.send('one')
  t.mock.timers.tick(50)
  channel.send('two')
  t.mock.timers.tick(40)
  raw.emit(ackFrame(1))
  t.mock.timers.tick(50)
  assert.equal(channel.readyState, 1, 'the settled first frame no longer expires')
  t.mock.timers.tick(10)
  assert.equal(channel.readyState, 3, 'the second deadline still expires at its original time')
  assert.equal(raw.sent.length, 2)
})

test('late ACKs on an old physical socket cannot release a replacement socket credit', t => {
  const oldRaw = new Socket(), newRaw = new Socket()
  const old = createMossLiveTransport(oldRaw), fresh = createMossLiveTransport(newRaw)
  t.after(() => { old.close(); fresh.close() })
  old.send('old'); old.close()
  fresh.send('fresh')
  const pending = fresh.bufferedAmount
  oldRaw.emit(ackFrame(1))
  assert.equal(fresh.bufferedAmount, pending)
  assert.equal(fresh.readyState, 1)
  newRaw.emit(ackFrame(1))
  assert.equal(fresh.bufferedAmount, 0)
})

for (const failure of ['close', 'send', 'ack']) {
  test(`${failure} cleans timers and listeners even when raw close settles asynchronously`, t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const timers = new Set()
    const schedule = globalThis.setTimeout, cancel = globalThis.clearTimeout
    t.mock.method(globalThis, 'setTimeout', (...args) => {
      const timer = schedule(...args)
      timers.add(timer)
      return timer
    })
    t.mock.method(globalThis, 'clearTimeout', timer => { timers.delete(timer); return cancel(timer) })
    const raw = new Socket()
    let rawCloses = 0, removed = 0, errors = 0, closes = 0
    t.mock.method(raw, 'close', () => { rawCloses += 1; raw.readyState = 2 })
    const remove = raw.removeEventListener.bind(raw)
    t.mock.method(raw, 'removeEventListener', (...args) => { removed += 1; remove(...args) })
    const channel = createMossLiveTransport(raw, { ackTimeoutMs: 10 })
    t.after(() => channel.close())
    channel.addEventListener('error', () => { errors += 1 })
    channel.addEventListener('close', () => { closes += 1 })
    channel.send('pending')
    assert.equal(timers.size, 1)
    if (failure === 'close') channel.close()
    else {
      t.mock.method(raw, 'send', () => { throw new Error('write failed') })
      if (failure === 'send') assert.throws(() => channel.send('failed'), /unavailable/)
      else raw.emit(dataFrame(1, 'incoming'))
    }
    assert.equal(channel.readyState, 3)
    assert.equal(raw.readyState, 2)
    assert.equal(channel.bufferedAmount, 0)
    assert.equal(removed, 3)
    assert.equal(timers.size, 0, 'all outstanding ACK deadlines were cancelled')
    t.mock.timers.tick(100)
    raw.readyState = 3
    raw.dispatchEvent(new Event('close'))
    raw.dispatchEvent(new Event('error'))
    raw.emit(ackFrame(1))
    channel.close()
    assert.equal(rawCloses, 1)
    assert.equal(errors, failure === 'close' ? 0 : 1)
    assert.equal(closes, 1)
  })
}
