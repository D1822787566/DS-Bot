const reference = ({ runId, turnId }) => ({ runId, turnId })
const keyOf = ref => JSON.stringify([ref.runId, ref.turnId])

// Construction is inert. Only an explicitly enqueued audio effect may create
// an AudioContext; no microphone or network access is performed by this player.
export function createMossLivePlayer({ createContext = () => new globalThis.AudioContext(), onChunkPlayed = () => {}, onStopped = () => {}, onError = () => {}, maxQueuedBytes = 2 * 1024 * 1024 } = {}) {
  if (!Number.isSafeInteger(maxQueuedBytes) || maxQueuedBytes < 2) throw new TypeError('Invalid playback limit')
  const runs = new Map()
  let context = null
  let ready = null
  let closed = false
  let nextAt = 0
  let queuedBytes = 0

  const release = entry => { queuedBytes -= entry.pendingBytes ?? 0; entry.pendingBytes = 0 }

  const contextReady = () => {
    if (!ready) {
      context = createContext()
      ready = Promise.resolve(context.resume()).then(() => context)
    }
    return ready
  }
  const recalculateTail = () => {
    nextAt = context?.currentTime ?? 0
    for (const run of runs.values()) {
      if (!run.stopped) for (const entry of run.entries) if (!entry.done && entry.end !== undefined) nextAt = Math.max(nextAt, entry.end)
    }
  }
  const stopSources = run => {
    for (const entry of run.entries) {
      release(entry)
      if (!entry.source) continue
      entry.source.onended = null
      if (!entry.done) { try { entry.source.stop() } catch { /* already ended */ } }
      entry.source.disconnect()
      entry.source.buffer = null
      entry.source = null
    }
  }

  const enqueue = async effect => {
    if (closed || effect?.type !== 'audio') return
    const ref = reference(effect)
    if (typeof ref.runId !== 'string' || typeof ref.turnId !== 'string' || typeof effect.chunkId !== 'string'
      || !(effect.audio instanceof Uint8Array) || !effect.audio.length || effect.audio.length % 2) throw new TypeError('Invalid PCM playback effect')
    const key = keyOf(ref)
    let run = runs.get(key)
    if (!run) {
      if (runs.size >= 4096) throw new Error('Audio response limit reached')
      run = { ...ref, entries: [], chunks: new Set(), stopped: false }
      runs.set(key, run)
    }
    if (run.stopped || run.chunks.has(effect.chunkId)) return
    if (queuedBytes + effect.audio.byteLength > maxQueuedBytes) throw new Error('Audio backlog exceeded')
    run.chunks.add(effect.chunkId)
    const bytes = effect.audio.slice()
    const entry = { chunkId: effect.chunkId, duration: bytes.length / 96000, durationMs: bytes.length / 96, done: false, pendingBytes: bytes.length }
    queuedBytes += bytes.length
    run.entries.push(entry)
    try {
      const audio = await contextReady()
      if (closed || run.stopped) return
      const buffer = audio.createBuffer(1, bytes.length / 2, 48000)
      const samples = buffer.getChannelData(0)
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      for (let i = 0; i < samples.length; i++) samples[i] = view.getInt16(i * 2, true) / 32768
      const source = audio.createBufferSource()
      source.buffer = buffer
      source.connect(audio.destination)
      entry.start = Math.max(audio.currentTime, nextAt)
      entry.end = entry.start + entry.duration
      entry.source = source
      nextAt = entry.end
      source.onended = () => {
        if (closed || run.stopped || entry.done) return
        entry.done = true
        release(entry)
        source.disconnect()
        source.buffer = null
        entry.source = null
        onChunkPlayed({ ...ref, chunkId: entry.chunkId })
      }
      source.start(entry.start)
    } catch {
      if (closed || run.stopped) return
      run.stopped = true
      stopSources(run)
      recalculateTail()
      onError({ ...ref, code: 'audio_unavailable' })
    }
  }

  const flush = ref => {
    if (closed) return
    const key = keyOf(ref)
    let run = runs.get(key)
    if (!run) {
      run = { ...reference(ref), entries: [], chunks: new Set(), stopped: false }
      runs.set(key, run)
    }
    if (run.stopped) return
    run.stopped = true
    const head = run.entries.find(entry => !entry.done)
    const elapsed = head?.start === undefined ? 0 : Math.max(0, Math.min(head.duration, (context?.currentTime ?? 0) - head.start))
    stopSources(run)
    recalculateTail()
    onStopped({ ...reference(ref), playedAudioMs: Math.min(head?.durationMs ?? 0, elapsed * 1000) })
  }

  const close = async () => {
    if (closed) return
    closed = true
    for (const run of runs.values()) { run.stopped = true; stopSources(run) }
    runs.clear()
    if (context) { try { await context.close() } catch { /* device already closed */ } }
  }
  return { enqueue, flush, close }
}
