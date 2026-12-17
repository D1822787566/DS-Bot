import { createHash } from 'node:crypto'

const id = value => typeof value === 'string' && value.length > 0 && value.length <= 256
const text = value => typeof value === 'string' && value.trim() !== '' && [...value].length <= 2000
const eventBook = botId => `voice-learning-${botId}`
const evidenceKey = value => JSON.stringify([value?.callId, value?.rowId, value?.version])
const dateOf = (at, timeZone) => {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: typeof timeZone === 'string' ? timeZone : 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(at))
  } catch { return new Intl.DateTimeFormat('en-CA', { timeZone: 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(at)) }
}
const automatic = row => {
  if (row?.role !== 'user' || row.stable !== true || !text(row.text) || !id(row.callId) || !id(row.id) || !Number.isSafeInteger(row.version)) return null
  const source = row.text.trim()
  let match = /\b(today|yesterday|tomorrow)\b[^.!?\n]{0,80}?\b(learned|studied|reviewed|finished|completed|continue(?:d)? studying)\b\s+([^.!?\n]{1,160})/iu.exec(source)
  let expression = match?.[1]?.toLowerCase(); let kind = expression === 'tomorrow' ? 'plan' : 'progress'; let subject = match?.[3]
  if (!match) {
    match = /\b(learned|studied|reviewed|finished|completed)\b\s+([^.!?\n]{1,160})\s+\b(today|yesterday)\b/iu.exec(source)
    expression = match?.[3]?.toLowerCase(); subject = match?.[2]
  }
  if (!match) {
    match = /(今天|昨天|明天)(?:继续)?(?:学完|学习?|复习|完成)([^，。！？\n]{1,160})/u.exec(source)
    expression = match?.[1]; subject = match?.[2]; kind = expression === '明天' ? 'plan' : 'progress'
  }
  if (!subject || !expression) return null
  subject = subject.replace(/[，。！？.!?]+$/u, '').trim()
  if (!subject) return null
  const offset = expression === 'yesterday' || expression === '昨天' ? -1 : expression === 'tomorrow' || expression === '明天' ? 1 : 0
  const day = new Date(row.receivedAt + offset * 86_400_000)
  const date = dateOf(day, row.timeZone)
  const activityKey = `auto:${date}:${subject.normalize('NFKC').toLocaleLowerCase('en')}`
  const eventId = createHash('sha256').update(JSON.stringify([row.callId, row.id, row.version, activityKey])).digest('hex')
  return { eventId, callId: row.callId, rowId: row.id, version: row.version, evidence: [{ callId: row.callId, rowId: row.id, version: row.version }],
    topic: subject, kind, text: source, occurredAt: row.receivedAt, date, dateExpression: expression, timeZone: row.timeZone, activityKey }
}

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
    const existing = state.rows.get(event.eventId)
    if (existing && !existing.forgotten) return { ...existing }
    const trusted = new Map((rt.mossLiveHistoryRows?.(botId) ?? []).filter(row => row.role === 'user' && row.stable === true)
      .map(row => [evidenceKey({ callId: row.callId, rowId: row.id, version: row.version }), row]))
    if (!event.evidence.every(item => trusted.has(evidenceKey(item)))) throw new Error('Invalid learning evidence')
    if (event.supersedes !== undefined && !state.rows.has(event.supersedes)) throw new Error('Invalid learning correction')
    const occurredAt = Number.isSafeInteger(event.occurredAt) ? event.occurredAt : Date.now()
    const row = { source: 'moss-live-learning', botId, eventId: event.eventId, callId: event.callId, rowId: event.rowId,
      topic: text(event.topic) ? event.topic : '', kind: event.kind === 'plan' ? 'plan' : 'progress', text: event.text,
      evidence: event.evidence.map(item => ({ callId: item.callId, rowId: item.rowId, version: item.version })), supersedes: event.supersedes ?? null,
      occurredAt, date: text(event.date) ? event.date : dateOf(occurredAt, event.timeZone),
      dateExpression: text(event.dateExpression) ? event.dateExpression : '', timeZone: typeof event.timeZone === 'string' ? event.timeZone : undefined,
      activityKey: id(event.activityKey) ? event.activityKey : event.topic, receivedAt: Date.now(), forgotten: false }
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
  const observe = notice => {
    if (!scope(notice?.botId) || !Number.isSafeInteger(notice?.seq)) return
    const rows = rt.mossLiveHistoryRows?.(notice.botId) ?? []
    for (const row of rows.filter(item => item.seq === notice.seq)) {
      const event = automatic(row)
      if (!event) continue
      void rt.recordMossLiveLearningEvent(notice.botId, event).catch(() => {})
    }
  }
  const offHistory = rt.onMossLiveHistoryDurable?.(observe)
  rt.ctx?.effect?.(() => () => offHistory?.(), 'ds-bot: automatic learning events')
  rt.onAdopted?.(() => cache.clear())
}
