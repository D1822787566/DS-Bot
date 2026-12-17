const idOf = value => (typeof value === 'string' && value.trim() !== '')
  || (Number.isSafeInteger(value) && value >= 0)
const epochOf = value => Number.isSafeInteger(value) && value >= 0

// Connection bindings come from the local transport, never from model output.
// Stable here means a settled transcript, not authentication of its speaker.
export class MossLiveTranscripts {
  #binding
  #rows = []
  #inputs = new Map()
  #outputs = new Map()

  constructor(binding) {
    if (typeof binding?.botId !== 'string' || binding.botId.trim() === ''
      || typeof binding.sessionId !== 'string' || binding.sessionId.trim() === ''
      || !epochOf(binding.epoch)) throw new TypeError('A local Bot/session/epoch binding is required')
    this.#binding = { botId: binding.botId, sessionId: binding.sessionId, epoch: binding.epoch }
  }

  #current(source) {
    return source?.botId === this.#binding.botId && source?.sessionId === this.#binding.sessionId
      && source?.epoch === this.#binding.epoch
  }

  #row(role, fields) {
    const row = {
      botId: this.#binding.botId, sessionId: this.#binding.sessionId,
      role, text: '', stable: false, interrupted: false, version: 1, ...fields,
    }
    this.#rows.push(row)
    return row
  }

  reconnect(nextEpoch) {
    if (!epochOf(nextEpoch) || nextEpoch <= this.#binding.epoch) return false
    this.#binding.epoch = nextEpoch
    return true
  }

  snapshot() {
    return this.#rows.map(row => ({ ...row }))
  }

  apply(event, source) {
    if (!this.#current(source) || !event || !event.data || typeof event.data !== 'object') return false
    const { action, data } = event
    if (action === 'input.transcript.updated' || action === 'input.transcript.done' || action === 'input.transcript.revised') {
      return this.#input(action, data)
    }
    if (action === 'response.created') {
      if (!idOf(data.run_id) || !idOf(data.turn_id) || !['speech', 'backchannel'].includes(data.kind)
        || this.#outputs.has(data.run_id)) return false
      const row = this.#row('assistant', {
        id: `output:${JSON.stringify(data.run_id)}`, runId: data.run_id, turnId: data.turn_id,
        generatedText: '',
      })
      this.#outputs.set(data.run_id, { row, epoch: this.#binding.epoch, done: false })
      return true
    }
    if (action !== 'output.transcript.updated' && action !== 'output.transcript.done' && action !== 'response.interrupted') return false
    const record = this.#outputs.get(data.run_id)
    if (!record || record.epoch !== this.#binding.epoch || record.row.interrupted) return false
    const { row } = record
    if (action === 'response.interrupted') {
      if (data.turn_id !== undefined && data.turn_id !== row.turnId) return false
      // Some interruption events omit text. Keep only the player's confirmed
      // prefix in that case; generation completion is never playback evidence.
      if (typeof data.text === 'string') row.text = data.text
      row.interrupted = true
      row.stable = true
      row.version += 1
      return true
    }
    if (data.turn_id !== row.turnId || typeof data.text !== 'string' || record.done
      || !data.text.startsWith(row.text)) return false
    const done = action === 'output.transcript.done'
    if (row.generatedText === data.text && !done) return false
    row.generatedText = data.text
    record.done = done
    row.stable = done && row.text === row.generatedText
    row.version += 1
    return true
  }

  #input(action, data) {
    if (!idOf(data.turn) || typeof data.text !== 'string') return false
    let row = this.#inputs.get(data.turn)
    if (action === 'input.transcript.revised') {
      if (!row?.stable || typeof data.previous !== 'string' || row.text !== data.previous || row.text === data.text) return false
      row.text = data.text
      row.version += 1
      return true
    }
    if (row?.stable) return false
    const done = action === 'input.transcript.done'
    if (row) {
      if (row.text === data.text && !done) return false
      row.text = data.text
      row.stable = done
      row.version += 1
    } else {
      row = this.#row('user', { id: `input:${JSON.stringify(data.turn)}`, turn: data.turn, text: data.text, stable: done })
      this.#inputs.set(data.turn, row)
    }
    return true
  }

  confirmPlayback({ runId, turnId, text } = {}, source) {
    if (!this.#current(source) || typeof text !== 'string') return false
    const record = this.#outputs.get(runId)
    if (!record || record.epoch !== this.#binding.epoch) return false
    const { row } = record
    if (row.turnId !== turnId || row.interrupted || text === row.text
      || !row.generatedText.startsWith(text) || !text.startsWith(row.text)) return false
    row.text = text
    row.stable = record.done && text === row.generatedText
    row.version += 1
    return true
  }
}
