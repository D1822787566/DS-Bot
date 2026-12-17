import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import vm from 'node:vm'

const source = await readFile(new URL('../src/client/moss-live-capture-worklet.js', import.meta.url), 'utf8')
const setup = (maxInFlightFrames = 8, sampleRate = 16000) => {
  let Processor, name
  class Base { port = { onmessage: null, messages: [], postMessage(message, transfers) { this.messages.push({ message: structuredClone(message, { transfer: transfers ?? [] }), transferred: transfers?.every(buffer => buffer.byteLength === 0) }) } } }
  vm.runInNewContext(source, { AudioWorkletProcessor: Base, sampleRate, registerProcessor: (n, p) => { name = n; Processor = p } })
  assert.equal(name, 'moss-live-capture')
  const processor = new Processor({ processorOptions: { maxInFlightFrames } })
  const run = (samples, size = samples?.length ?? 128) => {
    const out = new Float32Array(size).fill(1)
    const alive = processor.process(samples ? [[samples]] : [], [[out]])
    assert.ok(out.every(value => value === 0), 'microphone must never play back to output')
    return alive
  }
  const frames = () => processor.port.messages.filter(m => m.message.type === 'frame')
  return { processor, run, frames }
}

test('worklet emits 320-sample PCM16LE across variable render quantum sizes', () => {
  const h = setup()
  h.run(new Float32Array(37).fill(-1))
  h.run(new Float32Array(200).fill(1))
  h.run(new Float32Array(83).fill(0.5))
  assert.equal(h.frames().length, 1)
  const { message, transferred } = h.frames()[0]
  assert.equal(message.sequence, 0)
  assert.equal(message.pcm.byteLength, 640)
  assert.equal(transferred, true)
  const view = new DataView(message.pcm)
  assert.equal(view.getInt16(0, true), -32768)
  assert.equal(view.getInt16(74, true), 32767)
  assert.equal(view.getInt16(474, true), 16384)
})

test('silence is continuously framed even when an input channel is absent', () => {
  const h = setup()
  h.run(null, 320); h.run(new Float32Array(640))
  assert.equal(h.frames().length, 3)
  assert.ok(h.frames().every(({ message }) => new Uint8Array(message.pcm).every(byte => byte === 0)))
})

test('samples clip safely and nonfinite input cannot produce invalid PCM', () => {
  const h = setup()
  const values = new Float32Array(320)
  values.set([-5, 5, NaN, Infinity, -Infinity])
  h.run(values)
  const view = new DataView(h.frames()[0].message.pcm)
  assert.deepEqual(Array.from({ length: 5 }, (_, i) => view.getInt16(i * 2, true)), [-32768, 32767, 0, 0, 0])
})

test('unacknowledged worklet backlog is bounded and overrun stops capture', () => {
  const h = setup(2)
  assert.equal(h.run(new Float32Array(640)), true)
  assert.equal(h.run(new Float32Array(320)), false)
  assert.equal(h.frames().length, 2)
  assert.equal(h.processor.port.messages.at(-1).message.code, 'microphone_backpressure')
  assert.equal(h.run(new Float32Array(320)), false)
  assert.equal(h.processor.port.messages.length, 3)
})

test('only a matching ACK frees a frame slot; stop permanently revokes the processor', () => {
  const h = setup(1)
  h.run(new Float32Array(320))
  h.processor.port.onmessage({ data: { type: 'ack', sequence: 0 } })
  assert.equal(h.run(new Float32Array(320)), true)
  assert.equal(h.frames()[1].message.sequence, 1)
  h.processor.port.onmessage({ data: { type: 'ack', sequence: 0 } })
  assert.equal(h.run(new Float32Array(320)), false)
  const stopped = setup()
  stopped.run(new Float32Array(100))
  stopped.processor.port.onmessage({ data: { type: 'stop' } })
  assert.equal(stopped.run(new Float32Array(320)), false)
  assert.equal(stopped.frames().length, 0)
})

test('worklet independently fails closed for a non-16kHz context', () => {
  const h = setup(8, 48000)
  assert.equal(h.run(new Float32Array(320)), false)
  assert.equal(h.frames().length, 0)
  assert.equal(h.processor.port.messages[0].message.code, 'microphone_unavailable')
})

test('a large quantum still respects the exact window and zeros every output channel', () => {
  const h = setup(2)
  const left = new Float32Array(2000).fill(1), right = new Float32Array(2000).fill(1)
  assert.equal(h.processor.process([[new Float32Array(2000).fill(0.25)]], [[left, right]]), false)
  assert.ok(left.every(value => value === 0))
  assert.ok(right.every(value => value === 0))
  assert.equal(h.frames().length, 2)
})
