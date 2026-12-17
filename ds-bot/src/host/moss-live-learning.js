const id = value => typeof value === 'string' && value.length > 0 && value.length <= 256
const text = value => typeof value === 'string' && value.trim() !== '' && [...value].length <= 2000
const eventBook = botId => `voice-learning-${botId}`
const evidenceKey = value => JSON.stringify([value?.callId, value?.rowId, value?.version])

// Protected learning events are append-only ledger records. They are deliberately
// separate from ordinary MEMORY.md entries so tidy/review cannot expire them.
export function install(rt) {
  const cache = new Map()
  const scope = botId => typeof rt.readOnly === 'function' && rt.readOnly() === undefined
    && rt.botOf?.(botId) !== undefined && rt.chatOf?.(botId) !== undefined
  const load = botId => {
    let state = cache.get(botId)
    if (state) return state
    if (!scope(botId) || !rt.ledger) throw new Error('Learning events unavailable')
    state = { rows: new Map(), tail: Promise.resolve() }
    for (const row of rt.ledger.records(eventBook(botId))) {
      if (row?.source !== 'moss-live-learning' || row.botId !== botId || !id(row.eventId)
        || !text(row.text) || typeof row.forgotten !== 'boolean' || !Number.isSafeInteger(row.receivedAt)) continue
      const old = state.rows.get(row.eventId)
      if (!old || row.seq > old.seq) state.rows.set(row.eventId, { ...row })
    }
    cache.set(botId, state); return state
  }
  const append = async (botId, event) => {
    if (!scope(botId) || !id(event?.eventId) || !text(event?.text) || !id(event?.callId) || !id(event?.rowId)
      || !Array.isArray(event?.evidence) || event.evidence.length < 1 || event.evidence.length > 16
      || !event.evidence.every(item => id(item?.callId) && id(item?.rowId) && Number.isSafeInteger(item?.version) && item.version > 0)) throw new Error('Invalid learning event')
    const state = load(botId)
    const trusted = new Map((rt.mossLiveHistoryRows?.(botId) ?? []).filter(row => row.role === 'user' && row.stable === true)
      .map(row => [evidenceKey({ callId: row.callId, rowId: row.id, version: row.version }), row]))
    if (!event.evidence.every(item => trusted.has(evidenceKey(item)))) throw new Error('Invalid learning evidence')
    if (event.supersedes !== undefined && !state.rows.has(event.supersedes)) throw new Error('Invalid learning correction')
    const row = { source: 'moss-live-learning', botId, eventId: event.eventId, callId: event.callId, rowId: event.rowId,
      topic: text(event.topic) ? event.topic : '', kind: event.kind === 'plan' ? 'plan' : 'progress', text: event.text,
      evidence: event.evidence.map(item => ({ callId: item.callId, rowId: item.rowId, version: item.version })), supersedes: event.supersedes ?? null,
      occurredAt: Number.isSafeInteger(event.occurredAt) ? event.occurredAt : Date.now(), receivedAt: Date.now(), forgotten: false }
    state.tail = state.tail.then(async () => {
      const record = { seq: rt.ledger.lastSeq(eventBook(botId)) + 1, ...row }
      rt.ledger.append(eventBook(botId), record); await rt.ledger.flush(eventBook(botId))
      if (!rt.ledger.isPersisted(eventBook(botId), record)) throw new Error('Learning event persistence unavailable')
      state.rows.set(row.eventId, record)
    })
    await state.tail; return { ...row }
  }
  rt.recordMossLiveLearningEvent = append
  rt.mossLiveLearningEvents = (botId, { topic, limit = 100 } = {}) => {
    if (!scope(botId)) return []
    const all = [...load(botId).rows.values()]
    const superseded = new Set(all.map(row => row.supersedes).filter(Boolean))
    const rows = all.filter(row => !row.forgotten && !superseded.has(row.eventId) && (!topic || row.topic === topic))
      .sort((a, b) => a.occurredAt - b.occurredAt || a.seq - b.seq)
    return rows.slice(-Math.max(1, Math.min(512, limit))).map(row => ({ ...row }))
  }
  rt.mossLiveLearningProgress = (botId, { topic } = {}) => {
    const rows = rt.mossLiveLearningEvents(botId, { topic })
    const grouped = new Map()
    for (const row of rows) {
      const list = grouped.get(row.topic) ?? []
      list.push({ eventId: row.eventId, kind: row.kind, text: row.text, occurredAt: row.occurredAt })
      grouped.set(row.topic, list)
    }
    return [...grouped].map(([name, events]) => ({ topic: name, events }))
  }
  rt.forgetMossLiveLearning = async (botId, eventId) => {
    if (!scope(botId) || !id(eventId)) throw new Error('Invalid learning event')
    const state = load(botId); const current = state.rows.get(eventId)
    if (!current || current.forgotten) return false
    state.tail = state.tail.then(async () => {
      const record = { seq: rt.ledger.lastSeq(eventBook(botId)) + 1, ...current, receivedAt: Date.now(), forgotten: true }
      rt.ledger.append(eventBook(botId), record); await rt.ledger.flush(eventBook(botId)); state.rows.set(eventId, record)
    })
    await state.tail; return true
  }
  rt.onAdopted?.(() => cache.clear())
}
