class MossLiveCaptureProcessor extends globalThis.AudioWorkletProcessor {
  constructor({ processorOptions } = {}) {
    super()
    const limit = processorOptions?.maxInFlightFrames ?? 8
    this.limit = Number.isInteger(limit) && limit >= 1 && limit <= 32 ? limit : 8
    this.pending = new Set()
    this.sequence = 0
    this.offset = 0
    this.frame = new ArrayBuffer(640)
    this.view = new DataView(this.frame)
    this.stopped = false
    this.port.onmessage = ({ data }) => {
      if (data?.type === 'stop') { this.stopped = true; this.pending.clear(); this.offset = 0 }
      else if (data?.type === 'ack' && Number.isSafeInteger(data.sequence)) this.pending.delete(data.sequence)
    }
    if (globalThis.sampleRate !== 16000) this.fail('microphone_unavailable')
  }

  fail(code) {
    if (this.stopped) return
    this.stopped = true
    this.pending.clear()
    this.offset = 0
    this.port.postMessage({ type: 'error', code })
  }

  process(inputs, outputs) {
    for (const output of outputs) for (const channel of output) channel.fill(0)
    if (this.stopped) return false
    const input = inputs[0]?.[0]
    const length = outputs[0]?.[0]?.length ?? input?.length ?? 0
    for (let i = 0; i < length; i++) {
      const value = Number.isFinite(input?.[i]) ? Math.max(-1, Math.min(1, input[i])) : 0
      this.view.setInt16(this.offset * 2, Math.round(value * (value < 0 ? 32768 : 32767)), true)
      if (++this.offset !== 320) continue
      if (this.pending.size >= this.limit) { this.fail('microphone_backpressure'); return false }
      const sequence = this.sequence++
      this.pending.add(sequence)
      this.port.postMessage({ type: 'frame', sequence, pcm: this.frame }, [this.frame])
      this.frame = new ArrayBuffer(640)
      this.view = new DataView(this.frame)
      this.offset = 0
    }
    return true
  }
}

globalThis.registerProcessor('moss-live-capture', MossLiveCaptureProcessor)
