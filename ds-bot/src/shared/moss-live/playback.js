// Fixed to the initial media contract: mono PCM16 at 48 kHz. Generation events
// never acknowledge playback; only callbacks from the audio adapter may do so.
const BYTES_PER_MS = 96
const MAX_QUEUED_BYTES = 30 * 48000 * 2
const validId = value => typeof value === 'string' && value.length > 0 && value.length <= 256
const matches = (run, data) => run && run.runId === data?.run_id && run.turnId === data?.turn_id

export class MossLivePlayback {
  #epoch
  #runs = new Map()
  #pending = null
  #active = null
  #connected = true

  constructor({ botId, sessionId, epoch }) {
    if (!validId(botId) || !validId(sessionId) || !Number.isSafeInteger(epoch) || epoch < 1) throw new Error('Invalid playback binding')
    this.#epoch = epoch
  }

  reconnect(epoch) {
    if (!Number.isSafeInteger(epoch) || epoch <= this.#epoch) throw new Error('Playback epoch must increase')
    const effects = [...this.#runs.values()].filter(run => run.queue.length && !run.stopped).map(run => ({ type: 'flush', runId: run.runId, turnId: run.turnId }))
    this.#epoch = epoch
    this.#connected = true
    for (const run of this.#runs.values()) {
      run.stopped = true
      run.queue = []
      run.bytes = 0
      run.chunks.clear()
    }
    this.#pending = null
    this.#active = null
    return effects
  }

  disconnect(epoch) {
    if (epoch !== this.#epoch || !this.#connected) return []
    this.#connected = false
    this.#pending = null
    return [...this.#runs.values()].filter(run => run.queue.length && !run.stopped).map(run => ({ type: 'flush', runId: run.runId, turnId: run.turnId }))
  }

  receive(epoch, event) {
    if (!this.#connected || epoch !== this.#epoch || !event || typeof event !== 'object') return []
    const data = event.data
    if (event.action === 'response.created') {
      if (!validId(data?.run_id) || !validId(data?.turn_id) || !['speech', 'backchannel'].includes(data?.kind) || this.#runs.has(data.run_id)) return []
      // Bound metadata without evicting tombstones and replaying an old reply.
      if (this.#runs.size >= 4096) throw new Error('Playback response limit reached; reconnect required')
      const effects = this.#active ? this.#requestStop(this.#active) : []
      const run = { runId: data.run_id, turnId: data.turn_id, queue: [], chunks: new Set(), bytes: 0, generated: false, stopping: false, stopped: false, completed: false }
      this.#runs.set(run.runId, run)
      this.#active = run
      this.#pending = null
      return effects
    }
    const run = this.#runs.get(data?.run_id)
    if (event.action === 'response.audio.context') {
      this.#pending = null
      if (!matches(run, data) || run.stopping || run.stopped || run.completed || run.generated || !validId(data.chunk_id) || run.chunks.has(data.chunk_id)) return []
      this.#pending = { run, chunkId: data.chunk_id }
      return []
    }
    if (!matches(run, data)) return []
    if (event.action === 'response.audio.stop' || event.action === 'response.interrupted' || (event.action === 'response.ended' && ['aborted', 'failed'].includes(data.status))) return this.#requestStop(run)
    if (event.action === 'response.audio.done' && !run.stopping && !run.stopped) {
      run.generated = true
      return this.#finish(run)
    }
    return []
  }

  audio(epoch, audio) {
    if (!this.#connected || epoch !== this.#epoch) return []
    const pending = this.#pending
    this.#pending = null
    if (!pending) return []
    const { run, chunkId } = pending
    if (run.stopping || run.stopped || run.completed) return []
    if (!(audio instanceof Uint8Array) || !audio.byteLength || audio.byteLength % 2) return this.#requestStop(run)
    if (run.bytes + audio.byteLength > MAX_QUEUED_BYTES || run.chunks.size >= 8192) return this.#requestStop(run)
    run.chunks.add(chunkId)
    const durationMs = audio.byteLength / BYTES_PER_MS
    run.queue.push({ chunkId, durationMs, bytes: audio.byteLength })
    run.bytes += audio.byteLength
    return [{ type: 'audio', runId: run.runId, turnId: run.turnId, chunkId, audio, durationMs }]
  }

  chunkPlayed(epoch, { runId, turnId, chunkId }) {
    if (!this.#connected || epoch !== this.#epoch) return []
    const run = this.#runs.get(runId)
    if (!run || run.turnId !== turnId || run.stopped || run.stopping || run.queue[0]?.chunkId !== chunkId) return []
    run.bytes -= run.queue.shift().bytes
    return [{ action: 'playback.chunk.completed', run_id: runId, turn_id: turnId, chunk_id: chunkId }, ...this.#finish(run)]
  }

  stopped(epoch, { runId, turnId, playedAudioMs }) {
    if (!this.#connected || epoch !== this.#epoch) return []
    const run = this.#runs.get(runId)
    if (!run || run.turnId !== turnId || !run.stopping || run.stopped) return []
    if (!Number.isFinite(playedAudioMs) || playedAudioMs < 0 || playedAudioMs > (run.queue[0]?.durationMs ?? 0)) throw new Error('Invalid partial playback progress')
    run.stopped = true
    run.queue = []
    run.bytes = 0
    return [{ action: 'playback.stopped', run_id: runId, turn_id: turnId, played_audio_ms: playedAudioMs }]
  }

  interrupt(epoch, runId) {
    if (!this.#connected || epoch !== this.#epoch) return []
    const run = runId === undefined ? this.#active : this.#runs.get(runId)
    return run ? this.#requestStop(run) : []
  }

  #requestStop(run) {
    if (run.stopping || run.stopped || run.completed) return []
    run.stopping = true
    if (this.#pending?.run === run) this.#pending = null
    return [{ type: 'flush', runId: run.runId, turnId: run.turnId }]
  }

  #finish(run) {
    if (!run.generated || !run.chunks.size || run.queue.length || this.#pending?.run === run || run.stopping || run.stopped || run.completed) return []
    run.completed = true
    return [{ action: 'playback.completed', run_id: run.runId, turn_id: run.turnId }]
  }
}
