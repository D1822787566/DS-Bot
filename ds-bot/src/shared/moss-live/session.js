import { MossLiveConnection } from './connection.js'
import { MossLiveDelegations } from './delegations.js'
import { MossLivePlayback } from './playback.js'
import { MossLiveTranscripts } from './transcripts.js'

const result = () => ({ messages: [], audio: [], tasks: [] })

// No socket, device or execution privileges live here. An owning adapter must
// explicitly consume each effect and supply callbacks for actual playback.
export class MossLiveSession {
  #connection
  #live = null

  constructor(config) {
    this.#connection = new MossLiveConnection(config)
  }

  open(options) {
    return this.#connection.open(options)
  }

  snapshot() {
    return { ...this.#connection.snapshot(), transcripts: this.#live?.transcripts.snapshot() ?? [], delegations: this.#live?.delegations.snapshot() ?? [] }
  }

  disconnect(epoch) {
    const output = result()
    this.#connection.disconnect(epoch)
    output.audio = this.#live?.playback.disconnect(epoch) ?? []
    return output
  }

  receive(epoch, event) {
    const output = result()
    output.messages = this.#connection.receive(epoch, event)
    const state = this.#connection.snapshot()
    if (state.epoch !== epoch) return output
    if (state.state !== 'ready') {
      if (['failed', 'closed', 'disconnected', 'closing'].includes(state.state)) output.audio = this.#live?.playback.disconnect(epoch) ?? []
      return output
    }
    this.#bind(state)
    if (event?.action === 'input.speech.started') output.messages.push(...this.#connection.cancelAnswer())
    this.#live.transcripts.apply(event, this.#binding())
    this.#collectPlayback(this.#live.playback.receive(epoch, event), output)
    if (event?.action === 'response.interrupted' && event.data?.turn_id === undefined && typeof event.data?.run_id === 'string') {
      this.#collectPlayback(this.#live.playback.interrupt(epoch, event.data.run_id), output)
    }
    output.tasks = this.#live.delegations.receive(epoch, event)
    this.#flushCancelled(output, epoch)
    if (event?.action === 'input.speech.started') this.#collectPlayback(this.#live.playback.interrupt(epoch), output)
    this.#publishPlayed()
    return output
  }

  sendText(message) {
    const output = result()
    // Validation precedes cancellation: an invalid or duplicate send must not
    // interrupt a reply merely because the user is editing the draft.
    const messages = this.#connection.sendText(message)
    if (!messages.length) return output
    output.messages = [...this.#connection.cancelAnswer(), ...messages]
    this.#flushCancelled(output, this.#connection.snapshot().epoch)
    this.#collectPlayback(this.#live?.playback.interrupt(this.#connection.snapshot().epoch) ?? [], output)
    return output
  }

  cancelAnswer(options) {
    const output = result()
    output.messages = this.#connection.cancelAnswer(options)
    this.#flushCancelled(output, this.#connection.snapshot().epoch)
    if (!options?.eventId) this.#collectPlayback(this.#live?.playback.interrupt(this.#connection.snapshot().epoch, options?.runId) ?? [], output)
    return output
  }

  audio(epoch, bytes) {
    const output = result()
    if (this.#ready(epoch)) this.#collectPlayback(this.#live.playback.audio(epoch, bytes), output)
    return output
  }

  chunkPlayed(epoch, reference) {
    const output = result()
    if (this.#ready(epoch)) this.#collectPlayback(this.#live.playback.chunkPlayed(epoch, reference), output)
    this.#publishPlayed()
    return output
  }

  stopped(epoch, reference) {
    const output = result()
    if (this.#ready(epoch)) this.#collectPlayback(this.#live.playback.stopped(epoch, reference), output)
    return output
  }

  bindRun(reference) {
    const output = result()
    if (reference.sessionId === this.#live?.sessionId) output.tasks = this.#live.delegations.bindRun(reference)
    return output
  }

  updateRun(reference) {
    const output = result()
    if (reference.sessionId === this.#live?.sessionId) {
      const effects = this.#live.delegations.updateRun(reference)
      if (this.#connection.snapshot().state === 'ready') output.tasks = effects
    }
    return output
  }

  #ready(epoch) {
    const state = this.#connection.snapshot()
    return state.epoch === epoch && state.state === 'ready' && this.#live?.epoch === epoch
  }

  #binding() {
    return { botId: this.#connection.snapshot().botId, sessionId: this.#live.sessionId, epoch: this.#live.epoch }
  }

  #bind(state) {
    if (this.#live?.sessionId === state.sessionId) {
      if (state.epoch > this.#live.epoch) {
        this.#live.epoch = state.epoch
        this.#live.transcripts.reconnect(state.epoch)
        this.#live.playback.reconnect(state.epoch)
        this.#live.delegations.reconnect(state.epoch)
        this.#live.completed.clear()
      }
      return
    }
    const binding = { botId: state.botId, sessionId: state.sessionId, epoch: state.epoch }
    this.#live = { ...binding, transcripts: new MossLiveTranscripts(binding), playback: new MossLivePlayback(binding), delegations: new MossLiveDelegations(binding), completed: new Map() }
  }

  #collectPlayback(effects, output) {
    for (const effect of effects) {
      if (!effect.action) output.audio.push(effect)
      else {
        output.messages.push(effect)
        if (effect.action === 'playback.completed') this.#live.completed.set(effect.run_id, effect.turn_id)
      }
    }
  }

  #flushCancelled(output, epoch) {
    if (!this.#live) return
    for (const message of output.messages) {
      if (message.action !== 'response.cancel' || !message.run_id) continue
      const row = this.#live.transcripts.snapshot().find(item => item.runId === message.run_id)
      if (row) this.#collectPlayback(this.#live.playback.receive(epoch, { action: 'response.audio.stop', data: { run_id: row.runId, turn_id: row.turnId } }), output)
    }
  }

  #publishPlayed() {
    if (!this.#live) return
    for (const row of this.#live.transcripts.snapshot()) {
      if (row.role === 'assistant' && this.#live.completed.get(row.runId) === row.turnId) {
        this.#live.transcripts.confirmPlayback({ runId: row.runId, turnId: row.turnId, text: row.generatedText }, this.#binding())
      }
    }
  }
}
