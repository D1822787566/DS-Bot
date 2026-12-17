const stopTracks = stream => {
  for (const track of stream?.getTracks() ?? []) { try { track.stop() } catch { /* device already gone */ } }
}
const attempt = operation => { try { Promise.resolve(operation()).catch(() => {}) } catch { /* resource already closed */ } }

// Construction is inert; start is the only operation that requests a device.
export function createMossLiveCapture({
  workletUrl,
  baseUrl = globalThis.location?.href,
  onFrame = () => {},
  onError = () => {},
  createContext = options => new globalThis.AudioContext(options),
  getUserMedia = constraints => globalThis.navigator.mediaDevices.getUserMedia(constraints),
  createNode = (context, name, options) => new globalThis.AudioWorkletNode(context, name, options),
  maxInFlightFrames = 8,
} = {}) {
  let current = null
  let state = 'idle'
  let generation = 0
  const live = lease => current === lease && lease.generation === generation
  const release = lease => {
    lease.cancel(false)
    if (lease.node) {
      lease.node.onprocessorerror = null
      lease.node.port.onmessage = null
      attempt(() => lease.node.port.postMessage({ type: 'stop' }))
      attempt(() => lease.node.port.close())
      attempt(() => lease.node.disconnect())
    }
    if (lease.source) attempt(() => lease.source.disconnect())
    for (const track of lease.tracks ?? []) attempt(() => track.removeEventListener('ended', lease.ended))
    stopTracks(lease.stream)
    lease.pending.clear()
    if (lease.context) attempt(() => lease.context.close())
  }
  const finish = (lease, nextState, code) => {
    if (!live(lease)) return
    current = null
    generation++
    state = nextState
    release(lease)
    if (code) attempt(() => onError({ code }))
  }
  const fail = (lease, code = 'microphone_unavailable') => finish(lease, 'failed', code)
  const receive = (lease, message) => {
    if (!live(lease) || state !== 'running') return
    if (message?.type === 'error') {
      fail(lease, message.code === 'microphone_backpressure' ? message.code : 'microphone_unavailable')
      return
    }
    if (message?.type !== 'frame' || !Number.isSafeInteger(message.sequence) || message.sequence !== lease.nextSequence
      || !(message.pcm instanceof ArrayBuffer) || message.pcm.byteLength !== 640) {
      fail(lease, 'microphone_invalid_frame')
      return
    }
    if (lease.pending.size >= maxInFlightFrames) { fail(lease, 'microphone_backpressure'); return }
    const sequence = lease.nextSequence++
    lease.pending.add(sequence)
    try {
      Promise.resolve(onFrame(new Uint8Array(message.pcm))).then(result => {
        if (!live(lease)) return
        if (result === false) { fail(lease, 'microphone_backpressure'); return }
        lease.pending.delete(sequence)
        try { lease.node.port.postMessage({ type: 'ack', sequence }) } catch { fail(lease) }
      }, () => fail(lease, 'microphone_delivery_failed'))
    } catch { fail(lease, 'microphone_delivery_failed') }
  }
  const initialize = async lease => {
    try {
      if (!(workletUrl instanceof URL) && (typeof workletUrl !== 'string' || !workletUrl.trim())) throw new Error('Missing capture worklet')
      const base = new URL(baseUrl)
      const url = new URL(workletUrl, base)
      if (!['http:', 'https:'].includes(url.protocol) || url.origin !== base.origin
        || !Number.isInteger(maxInFlightFrames) || maxInFlightFrames < 1 || maxInFlightFrames > 32) throw new Error('Invalid capture configuration')
      lease.context = createContext({ sampleRate: 16000 })
      if (lease.context.sampleRate !== 16000) throw new Error('Unsupported capture sample rate')
      await lease.context.resume()
      if (!live(lease)) return false
      await lease.context.audioWorklet.addModule(url.href, { credentials: 'same-origin' })
      if (!live(lease)) return false
      const stream = await getUserMedia({ audio: { channelCount: 1, sampleRate: 16000, echoCancellation: true, noiseSuppression: true }, video: false })
      // Permission cannot be aborted: a late success still owns tracks to stop.
      if (!live(lease)) { stopTracks(stream); return false }
      lease.stream = stream
      lease.tracks = stream.getAudioTracks()
      if (!lease.tracks.length || lease.tracks.some(track => track.readyState === 'ended')) throw new Error('Capture track unavailable')
      lease.ended = () => fail(lease)
      for (const track of lease.tracks) track.addEventListener('ended', lease.ended)
      lease.source = lease.context.createMediaStreamSource(stream)
      lease.node = createNode(lease.context, 'moss-live-capture', {
        numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], channelCount: 1, channelCountMode: 'explicit', processorOptions: { maxInFlightFrames },
      })
      lease.node.port.onmessage = event => receive(lease, event.data)
      lease.node.onprocessorerror = () => fail(lease)
      lease.source.connect(lease.node)
      // The processor writes zeros; this connection only keeps rendering alive.
      lease.node.connect(lease.context.destination)
      state = 'running'
      return true
    } catch { fail(lease); return false }
  }
  const start = () => {
    if (current) return current.started
    const lease = { generation: ++generation, pending: new Set(), nextSequence: 0 }
    const cancelled = new Promise(resolve => { lease.cancel = resolve })
    current = lease
    state = 'starting'
    lease.started = Promise.race([initialize(lease), cancelled])
    return lease.started
  }
  const stop = () => {
    if (current) finish(current, 'stopped')
    else state = 'stopped'
  }
  const snapshot = () => ({ state, inFlightFrames: current?.pending.size ?? 0 })
  return { start, stop, snapshot }
}
