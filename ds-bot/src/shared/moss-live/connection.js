const idPattern = /^[A-Za-z0-9_-]{1,64}$/

function required(value, name) {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${name} is required`)
  return value
}

function validAudio(audio, rate) {
  return audio?.format === 'pcm16' && audio.sample_rate === rate && audio.channels === 1
}

// Transport ownership and Bot identity come from the caller, never from a remote event.
export class MossLiveConnection {
  #config
  #epoch = 0
  #connected = false
  #state = 'disconnected'
  #sessionId = null
  #requestedSessionId = null
  #error = null
  #usage = null
  #texts = new Map()
  #pendingReplies = new Map()
  #terminalRuns = new Set()
  #activeRun = null

  constructor({ botId, voiceId, persona = {}, instructions = '', replyLanguage = 'zh' }) {
    required(botId, 'botId')
    required(voiceId, 'voiceId')
    if (!persona || typeof persona !== 'object' || Array.isArray(persona)) throw new TypeError('persona must be an object')
    if (typeof instructions !== 'string' || [...instructions].length > 16000) throw new TypeError('instructions exceed the protocol limit')
    required(replyLanguage, 'replyLanguage')
    this.#config = structuredClone({ botId, voiceId, persona, instructions, replyLanguage })
  }

  open({ resume = false } = {}) {
    if (this.#connected) throw new Error('disconnect the previous transport before opening another')
    if (typeof resume !== 'boolean') throw new TypeError('resume must be a boolean')
    if (resume && !this.#sessionId) throw new Error('no saved session to resume')
    this.#requestedSessionId = resume ? this.#sessionId : null
    if (!resume) {
      this.#sessionId = null
      this.#terminalRuns.clear()
    }
    this.#epoch += 1
    this.#connected = true
    this.#state = 'attach'
    this.#error = null
    this.#usage = null
    this.#activeRun = null
    this.#pendingReplies.clear()
    const attach = { action: 'attach_session', memory_scope: 'session', delegation: { type: 'client' } }
    if (resume) attach.session_id = this.#requestedSessionId
    return { epoch: this.#epoch, messages: [attach] }
  }

  disconnect(epoch) {
    if (epoch !== this.#epoch || !this.#connected) return
    this.#connected = false
    this.#state = 'disconnected'
    this.#activeRun = null
  }

  snapshot() {
    return structuredClone({ botId: this.#config.botId, epoch: this.#epoch, state: this.#state,
      sessionId: this.#sessionId, screenEnabled: false, error: this.#error, usage: this.#usage })
  }

  #fail(code) {
    this.#state = 'failed'
    this.#error = code
    this.#activeRun = null
    return []
  }

  receive(epoch, message) {
    if (!this.#connected || epoch !== this.#epoch || this.#state === 'failed') return []
    if (!message || typeof message.action !== 'string') return []
    const { action, data = {} } = message
    if (!data || typeof data !== 'object' || Array.isArray(data)) return []
    if (action === 'error') return this.#fail('remote_error')
    if (action === 'session.closed') {
      if (data.session_id && data.session_id !== this.#sessionId) return []
      const usage = data.usage
      if (usage && ['audio_duration_ms', 'video_duration_ms', 'web_search_count'].every(
        key => Number.isFinite(usage[key]) && usage[key] >= 0)) {
        this.#usage = { audio_duration_ms: usage.audio_duration_ms, video_duration_ms: usage.video_duration_ms,
          web_search_count: usage.web_search_count }
      }
      this.#state = 'closed'
      this.#connected = false
      this.#activeRun = null
      return []
    }
    if (action === 'session.closing') {
      this.#state = 'closing'
      this.#activeRun = null
      return []
    }
    if (this.#state === 'closing') return []
    if (this.#state === 'attach' && action === 'session_attached') {
      if (typeof data.session_id !== 'string' || !data.session_id || data.memory_scope !== 'session'
        || data.delegation !== 'client' || (this.#requestedSessionId && data.session_id !== this.#requestedSessionId)) {
        return this.#fail('session_binding_mismatch')
      }
      this.#sessionId = data.session_id
      this.#state = 'voice'
      return [{ action: 'change_voice', voice_name: this.#config.voiceId }]
    }
    if (this.#state === 'voice' && action === 'voice_changed') {
      if (data.name !== this.#config.voiceId) return this.#fail('voice_mismatch')
      this.#state = 'session'
      return [{ action: 'session.update', session: structuredClone({ persona: this.#config.persona,
        instructions: this.#config.instructions, reply_language: this.#config.replyLanguage }) }]
    }
    if (this.#state === 'session' && action === 'session.updated') {
      if (data.error !== '') return this.#fail('session_configuration_failed')
      this.#state = 'media'
      return [{ action: 'media.configure', profile: 'standard', playback: 'client',
        input_audio: { format: 'pcm16' }, output_audio: { format: 'pcm16', sample_rate: 48000 } }]
    }
    if (this.#state === 'media' && action === 'media.configured') {
      if (data.error !== '' || data.playback !== 'client' || !validAudio(data.input_audio, 16000)
        || !validAudio(data.output_audio, 48000)) return this.#fail('media_configuration_failed')
      this.#state = 'ready'
      return []
    }
    if (this.#state !== 'ready') return []
    if (action === 'conversation.item.created') {
      const item = data.item
      const pending = this.#texts.get(item?.id)
      if (!pending || pending.epoch !== epoch || pending.state !== 'writing' || item.type !== 'message' || item.role !== 'user') return []
      pending.state = 'response_requested'
      this.#pendingReplies.set(pending.eventId, { cancelled: false })
      // event_id is a correlation key, not a documented idempotency guarantee.
      return [{ action: 'response.create', event_id: pending.eventId,
        response: { instructions: `Respond to the user message with ID ${item.id}.`, interrupt: true } }]
    }
    if (action === 'response.created' && typeof data.run_id === 'string' && data.run_id && typeof data.turn_id === 'string' && data.turn_id) {
      if (this.#terminalRuns.has(data.run_id)) return []
      const pending = this.#pendingReplies.get(data.client_event_id)
      this.#pendingReplies.delete(data.client_event_id)
      this.#activeRun = data.run_id
      if (pending?.cancelled) return [{ action: 'response.cancel', run_id: data.run_id }]
    }
    if (action === 'response.cancelled') this.#pendingReplies.delete(data.client_event_id)
    if ((action === 'response.ended' || action === 'response.interrupted') && typeof data.run_id === 'string' && data.run_id) {
      this.#terminalRuns.add(data.run_id)
      if (data.run_id === this.#activeRun) this.#activeRun = null
    }
    return []
  }

  sendText({ id, text }) {
    this.#requireReady()
    if (typeof id !== 'string' || !idPattern.test(id) || id.startsWith('item_')) throw new TypeError('invalid message id')
    if (typeof text !== 'string' || !text.trim() || [...text].length > 8000) throw new TypeError('invalid message text')
    const previous = this.#texts.get(id)
    if (previous) {
      if (previous.text !== text) throw new Error('cannot reuse a message id with different text')
      return []
    }
    this.#texts.set(id, { text, epoch: this.#epoch, eventId: `reply-${id}`, state: 'writing' })
    return [{ action: 'conversation.item.create', item: { id, type: 'message', role: 'user', content: text } }]
  }

  cancelAnswer({ runId, eventId } = {}) {
    this.#requireReady()
    if (runId !== undefined && eventId !== undefined) throw new TypeError('choose one response cancellation identifier')
    if (runId !== undefined) return [{ action: 'response.cancel', run_id: required(runId, 'runId') }]
    if (eventId !== undefined) {
      required(eventId, 'eventId')
      const pending = this.#pendingReplies.get(eventId)
      if (pending) pending.cancelled = true
      return [{ action: 'response.cancel', event_id: eventId }]
    }
    if (this.#activeRun) return [{ action: 'response.cancel', run_id: this.#activeRun }]
    const pendingId = [...this.#pendingReplies.keys()].at(-1)
    return pendingId ? this.cancelAnswer({ eventId: pendingId }) : []
  }

  #requireReady() {
    if (this.#state !== 'ready' || !this.#connected) throw new Error('connection is not ready')
  }
}
