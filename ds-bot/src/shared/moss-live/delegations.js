const STATUSES = new Set(['queued', 'running', 'waiting_human', 'completed', 'stopped', 'failed'])
const TERMINAL = new Set(['completed', 'stopped', 'failed'])
const clone = value => JSON.parse(JSON.stringify(value))
const identifier = value => typeof value === 'string' && value.length > 0 && value.length <= 1024 && value.trim() === value
  && [...value].every(char => char.charCodeAt(0) >= 32 && char.charCodeAt(0) !== 127)
const boundedText = (value, max) => typeof value === 'string' && value.trim().length > 0 && [...value].length <= max

function idempotencyKey(botId, sessionId, delegationId) {
  try {
    const key = `mlm:${[botId, sessionId, delegationId].map(encodeURIComponent).join(':')}`
    return key.length <= 200 ? key : null
  } catch {
    return null
  }
}

function payloadOf(data) {
  if (data?.delegation?.type !== 'delegation' || data.delegation.target !== 'client'
    || !identifier(data.delegation.id) || !boundedText(data.objective, 8000)
    || !identifier(data.owner_turn_id) || !['task', 'reasoning'].includes(data.purpose)
    || !Array.isArray(data.context) || data.context.length > 6) return null
  const context = []
  for (const entry of data.context) {
    if (!entry || !['user', 'assistant'].includes(entry.role) || !boundedText(entry.content, 600)) return null
    context.push({ role: entry.role, content: entry.content })
  }
  return { objective: data.objective, context, ownerTurnId: data.owner_turn_id, purpose: data.purpose }
}

export class MossLiveDelegations {
  #botId
  #sessionId
  #epoch
  #max
  #records = new Map()

  constructor({ botId, sessionId, epoch = 1, maxDelegations = 32 }) {
    if (!identifier(botId) || !identifier(sessionId)) throw new TypeError('A local Bot and session binding is required')
    if (!Number.isSafeInteger(epoch) || epoch < 1) throw new RangeError('Invalid connection epoch')
    if (!Number.isSafeInteger(maxDelegations) || maxDelegations < 1 || maxDelegations > 32) throw new RangeError('Invalid delegation limit')
    this.#botId = botId
    this.#sessionId = sessionId
    this.#epoch = epoch
    this.#max = maxDelegations
  }

  reconnect(nextEpoch) {
    if (!Number.isSafeInteger(nextEpoch) || nextEpoch <= this.#epoch) return false
    this.#epoch = nextEpoch
    return true
  }

  receive(epoch, event) {
    if (epoch !== this.#epoch || !event || typeof event !== 'object') return []
    if (event.action === 'session.delegation.cancelled') return this.#cancel(event.data?.delegation_id)
    if (event.action !== 'session.delegation.created') return []
    const payload = payloadOf(event.data)
    if (!payload) return []
    const delegationId = event.data.delegation.id
    const current = this.#records.get(delegationId)
    if (current) {
      if (current.fingerprint && current.fingerprint !== JSON.stringify(payload)) current.conflict = true
      return []
    }
    const key = idempotencyKey(this.#botId, this.#sessionId, delegationId)
    if (!key || this.#records.size >= this.#max) return []
    const record = this.#record(delegationId)
    Object.assign(record, payload, { fingerprint: JSON.stringify(payload), idempotencyKey: key })
    return [{
      type: 'dispatch', botId: this.#botId, sessionId: this.#sessionId, delegationId,
      idempotencyKey: key, mode: 'chat', objective: payload.objective, context: clone(payload.context),
    }]
  }

  bindRun({ delegationId, botId, runId }) {
    const record = this.#records.get(delegationId)
    if (botId !== this.#botId || !identifier(runId) || !record?.fingerprint || record.runId) return []
    // One execution resource cannot acquire two independently cancellable owners.
    if ([...this.#records.values()].some(row => row.runId === runId)) return []
    record.runId = runId
    return record.cancelled ? this.#cancelIntent(record) : []
  }

  updateRun({ delegationId, botId, runId, sequence, status, text }) {
    const record = this.#records.get(delegationId)
    if (botId !== this.#botId || !record?.runId || record.runId !== runId
      || !Number.isSafeInteger(sequence) || sequence < 0 || sequence <= record.sequence
      || !STATUSES.has(status) || TERMINAL.has(record.executorStatus)
      || (status === 'queued' && !['unknown', 'queued'].includes(record.executorStatus))
      || (text !== undefined && (typeof text !== 'string' || [...text].length > 2000))) return []
    record.sequence = sequence
    record.executorStatus = status
    if (record.cancelled) return []
    return [{ type: 'report', botId: this.#botId, sessionId: this.#sessionId, delegationId, runId, sequence, status, text: text ?? '' }]
  }

  snapshot() {
    return [...this.#records.values()].map(({ fingerprint: _fingerprint, ...record }) => clone(record))
  }

  #record(delegationId) {
    const record = {
      botId: this.#botId, sessionId: this.#sessionId, delegationId,
      runId: null, executorStatus: 'unknown', cancelled: false, sequence: -1, conflict: false,
      objective: '', context: [], fingerprint: null, idempotencyKey: null,
    }
    this.#records.set(delegationId, record)
    return record
  }

  #cancel(delegationId) {
    if (!identifier(delegationId)) return []
    let record = this.#records.get(delegationId)
    if (!record) {
      if (this.#records.size >= this.#max) return []
      // Do not evict these tombstones: a delayed created event must not dispatch.
      record = this.#record(delegationId)
    }
    if (record.cancelled) return []
    record.cancelled = true
    return record.runId && !TERMINAL.has(record.executorStatus) ? this.#cancelIntent(record) : []
  }

  #cancelIntent(record) {
    // This is not a stop command: chat Run cancellation can stop unrelated work.
    return [{
      type: 'cancel-intent', botId: this.#botId, sessionId: this.#sessionId,
      delegationId: record.delegationId, runId: record.runId, requiresOwnershipCheck: true,
    }]
  }
}
