const stopTracks = stream => { for (const track of stream?.getTracks?.() ?? []) { try { track.stop() } catch { /* already ended */ } } }

export function createMossLiveScreen({ negotiate, setEnabled, onFrame, onError = () => {}, onState = () => {}, sampleClock,
  getDisplayMedia = options => navigator.mediaDevices.getDisplayMedia(options),
  createEncoder = callbacks => new VideoEncoder(callbacks),
  isConfigSupported = config => VideoEncoder.isConfigSupported(config),
  createProcessor = track => new MediaStreamTrackProcessor({ track }),
} = {}) {
  if (![negotiate, setEnabled, onFrame, sampleClock].every(fn => typeof fn === 'function')) throw new TypeError('Screen transport callbacks required')
  let generation = 0, current = null, opening = false
  const snapshot = () => ({ enabled: current?.enabled === true, opening })
  const stop = () => {
    generation++; opening = false
    const lease = current; current = null
    onState(snapshot())
    if (!lease) return
    lease.track?.removeEventListener('ended', lease.ended)
    stopTracks(lease.stream)
    try { lease.encoder?.close() } catch { /* already closed */ }
    try { Promise.resolve(lease.reader?.cancel()).catch(() => {}) } catch { /* already released */ }
    if (lease.enabled) { try { setEnabled(false) } catch { /* host disconnect also revokes video */ } }
  }
  const fail = () => { stop(); onError('screen_unavailable') }
  const start = async () => {
    if (opening || current) return false
    opening = true
    const own = ++generation
    const lease = { enabled: false, first: true, lastInput: -Infinity, lastKey: -Infinity, captures: new Map() }
    current = lease
    onState(snapshot())
    const live = () => current === lease && own === generation
    try {
      // Invoke before the first await: the browser's transient user activation
      // must reach the native source picker, never an automatic source choice.
      const stream = await getDisplayMedia({ video: true, audio: false })
      if (!live()) { stopTracks(stream); return false }
      lease.stream = stream
      const tracks = stream.getVideoTracks()
      if (tracks.length !== 1 || stream.getAudioTracks().length !== 0) throw new Error('Screen-only stream required')
      lease.track = tracks[0]
      lease.ended = () => { if (live()) stop() }
      lease.track.addEventListener('ended', lease.ended, { once: true })
      const media = await negotiate()
      if (!live()) return false
      if (media?.codec !== 'vp8' || !Number.isInteger(media.fps) || media.fps < 1 || media.fps > 30
        || !Number.isInteger(media.bitrate_kbps) || media.bitrate_kbps < 16 || media.bitrate_kbps > 4000
        || !Number.isInteger(media.max_long_side) || media.max_long_side < 64 || media.max_long_side > 1920
        || !Number.isInteger(media.keyframe_interval_ms) || media.keyframe_interval_ms < 100 || media.keyframe_interval_ms > 10_000) throw new Error('Invalid negotiated screen stream')
      lease.media = media
      lease.reader = createProcessor(lease.track).readable.getReader()
      lease.encoder = createEncoder({
        error: () => { if (live()) fail() },
        output: chunk => {
          if (!live() || !lease.enabled) return
          try {
            const captureSamples = lease.captures.get(chunk.timestamp)
            lease.captures.delete(chunk.timestamp)
            if (!Number.isSafeInteger(captureSamples) || captureSamples < 0 || !Number.isSafeInteger(chunk.byteLength)
              || chunk.byteLength < 1 || chunk.byteLength > 512 * 1024) throw new Error('Invalid encoded frame')
            const bytes = new Uint8Array(chunk.byteLength); chunk.copyTo(bytes)
            if (onFrame({ bytes, keyFrame: chunk.type === 'key', captureSamples }) === false) throw new Error('Screen backlog')
          } catch { fail() }
        },
      })
      lease.enabled = true
      setEnabled(true)
      opening = false
      onState(snapshot())
      void (async () => {
        try {
          while (live()) {
            const { done, value: frame } = await lease.reader.read()
            if (done) { if (live()) stop(); break }
            try {
              if (!live()) continue
              const samples = sampleClock()
              if (!Number.isSafeInteger(samples) || samples < 0) throw new Error('Invalid media clock')
              if (!Number.isFinite(frame.timestamp) || frame.timestamp - lease.lastInput < 1_000_000 / media.fps) continue
              if (lease.encoder.encodeQueueSize >= 3 || lease.captures.size >= 4) throw new Error('Encoder backlog')
              if (!lease.configured) {
                const width = frame.displayWidth, height = frame.displayHeight
                if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) throw new Error('Invalid screen dimensions')
                const scale = Math.min(1, media.max_long_side / Math.max(width, height))
                const config = { codec: 'vp8', width: Math.max(2, Math.floor(width * scale / 2) * 2), height: Math.max(2, Math.floor(height * scale / 2) * 2),
                  bitrate: media.bitrate_kbps * 1000, framerate: media.fps, latencyMode: 'realtime' }
                const supported = await isConfigSupported(config)
                if (!live()) continue
                if (!supported?.supported) throw new Error('Unsupported screen encoder')
                lease.encoder.configure(config); lease.configured = true
              }
              const keyFrame = lease.first || frame.timestamp - lease.lastKey >= media.keyframe_interval_ms * 1000
              lease.captures.set(frame.timestamp, samples)
              lease.encoder.encode(frame, { keyFrame })
              lease.first = false; lease.lastInput = frame.timestamp
              if (keyFrame) lease.lastKey = frame.timestamp
            } finally { frame.close() }
          }
        } catch { if (live()) fail() }
        finally { try { lease.reader.releaseLock() } catch { /* a pending read was cancelled */ } }
      })()
      return true
    } catch {
      if (live()) fail()
      return false
    }
  }
  return { start, stop, snapshot }
}
