import { randomUUID } from 'node:crypto'

const PAGE_SIZE = 512
const LINE_CHARS = 1200
const ANCHOR_CHARS = 4096
const compare = (a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) || (a[2] < b[2] ? -1 : a[2] > b[2] ? 1 : 0)
const orderOf = row => [row.receivedAt, row.callId, row.id]
const scopeOf = sessions => {
  if (sessions === undefined) return null
  if (!Array.isArray(sessions) || sessions.some(value => typeof value !== 'string' || !value)) throw new TypeError('Invalid voice history scope')
  return [...new Set(sessions)].sort()
}
const capped = (value, fallback, maximum) => Number.isSafeInteger(value) && value > 0 ? Math.min(maximum, value) : fallback
export const mossLiveAnchor = row => `voice ${JSON.stringify([row.callId, row.id])}`
const anchorOf = text => {
  if (typeof text !== 'string' || !text.startsWith('voice ') || text.length > 8192) return null
  try {
    const value = JSON.parse(text.slice(6))
    return Array.isArray(value) && value.length === 2 && value.every(item => typeof item === 'string' && item.length > 0) ? value : null
  } catch { return null }
}
const itemOf = row => ({ kind: row.role === 'user' ? 'user' : 'bot', time: row.receivedAt, text: row.text,
  source: 'moss-live-host', voice: { callId: row.callId, id: row.id, version: row.version, stable: row.stable, interrupted: row.interrupted },
  anchor: mossLiveAnchor(row), key: `voice:${JSON.stringify([row.callId, row.id])}` })
const readRows = (rt, botId, sessions) => {
  const rows = []
  let afterSeq = 0
  let more
  do {
    const page = rt.mossLiveHistoryPage(botId, { afterSeq, limit: PAGE_SIZE })
    for (const row of page.rows) if (sessions === null || sessions.includes(row.chatSessionId)) rows.push(row)
    const next = page.rows.at(-1)?.seq
    if (page.more && (!Number.isSafeInteger(next) || next <= afterSeq)) throw new Error('Voice history paging did not advance')
    afterSeq = next ?? afterSeq; more = page.more
  } while (more)
  return { rows: rows.sort((a, b) => compare(orderOf(a), orderOf(b))), version: rt.mossLiveHistoryVersion(botId) }
}

export function install(rt) {
  const line = (row, maximum = LINE_CHARS, start = 0) => {
    const flags = `${row.stable ? '' : ', partial'}${row.interrupted ? ', interrupted' : ''}`
    const header = `[${mossLiveAnchor(row)} · ${rt.clock?.(row.receivedAt) ?? row.receivedAt} · v${row.version}${flags}] ${row.role === 'user' ? 'User' : 'You'}: `
    const text = row.text.slice(start, start + maximum); const end = start + text.length
    const hint = end < row.text.length ? `; pass around: ${JSON.stringify(mossLiveAnchor(row))}, offset: ${end} to read more` : ''
    return `${header}${text}${start > 0 || end < row.text.length ? `\n… (showing characters ${start}–${end} of ${row.text.length}${hint})` : ''}`
  }
  rt.mossLiveChatPage = (botId, { cursor, limit = 80, chatSessionIds } = {}) => {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 512) throw new TypeError('Invalid voice page limit')
    const scope = scopeOf(chatSessionIds)
    const source = readRows(rt, botId, scope)
    const reset = () => ({ items: [], cursor: null, reset: true })
    if (source.version === undefined) return reset()
    if (cursor && (cursor.kind !== 'moss-live-voice' || cursor.botId !== botId || cursor.version !== source.version
      || JSON.stringify(cursor.scope) !== JSON.stringify(scope) || !Array.isArray(cursor.before) || cursor.before.length !== 3)) return reset()
    const eligible = cursor ? source.rows.filter(row => compare(orderOf(row), cursor.before) < 0) : source.rows
    const page = eligible.slice(-limit)
    return { items: page.map(itemOf), cursor: eligible.length > page.length
      ? { kind: 'moss-live-voice', botId, version: source.version, scope, before: orderOf(page[0]) } : null, reset: false }
  }
  rt.mossLiveChatQuery = (botId, { query = '', around = '', offset = 0, limit = 20, chatSessionIds } = {}) => {
    const { rows, version } = readRows(rt, botId, scopeOf(chatSessionIds))
    if (version === undefined) return { rows: [], lines: [], every: true, unavailable: true }
    const count = capped(limit, 20, 50)
    if (around !== '') {
      const anchor = anchorOf(around)
      if (!anchor) return { rows: [], lines: [], error: 'Not a voice anchor.' }
      const at = rows.findIndex(row => row.callId === anchor[0] && row.id === anchor[1])
      if (at < 0) return { rows: [], lines: [], exact: false }
      const start = Math.min(rows[at].text.length, Number.isSafeInteger(offset) && offset > 0 ? offset : 0)
      const nearby = start > 0 ? [rows[at]] : rows.slice(Math.max(0, at - 3), at + 4)
      return { rows: nearby.map(itemOf), lines: nearby.map(row => line(row, row === rows[at] ? ANCHOR_CHARS : LINE_CHARS, row === rows[at] ? start : 0)),
        exact: true, continued: start > 0, version }
    }
    const terms = [...new Set(String(query).slice(0, 160).normalize('NFKC').toLocaleLowerCase('en').trim().split(/\s+/u).filter(Boolean))]
    let found = rows
    let every = true
    if (terms.length) {
      const ranked = rows.map(row => ({ row, score: terms.filter(term => row.text.normalize('NFKC').toLocaleLowerCase('en').includes(term)).length }))
      const all = ranked.filter(item => item.score === terms.length)
      every = all.length > 0
      found = (every ? all : ranked.filter(item => item.score > 0)).sort((a, b) => b.score - a.score || compare(orderOf(b.row), orderOf(a.row))).slice(0, count).map(item => item.row)
    } else found = rows.slice(-count)
    found.sort((a, b) => compare(orderOf(a), orderOf(b)))
    return { rows: found.map(itemOf), lines: found.map(row => line(row)), every, version }
  }
  rt.mossLiveMergedChatPage = createMossLiveChatPager(rt, (...args) => rt.chatPage(...args))
}

// A short-lived cursor retains only the unconsumed native DSH page, never a
// rebuilt DSH event history. Voice revisions invalidate the merge instead of
// replaying a row or moving its original position into an older-page response.
export function createMossLiveChatPager(rt, basePage, { limit = 80, maxCursors = 64, ttlMs = 5 * 60_000, maxBufferedItems = 1024,
  maxBufferedBytes = 4 * 1024 * 1024, maxPageFetches = 4, maxRequests = maxCursors, now = Date.now } = {}) {
  if (typeof basePage !== 'function' || typeof now !== 'function'
    || ![limit, maxCursors, ttlMs, maxBufferedItems, maxBufferedBytes, maxPageFetches, maxRequests].every(value => Number.isSafeInteger(value) && value > 0)) throw new TypeError('Invalid merge page configuration')
  const cursors = new Map()
  let inFlight = 0
  const run = async (botId, cursor, steps = false) => {
    const reset = () => ({ items: [], cursor: null, reset: true })
    const source = readRows(rt, botId, null)
    if (source.version === undefined) return reset()
    const time = now()
    for (const [token, state] of cursors) if (state.until <= time) cursors.delete(token)
    let state
    if (cursor !== undefined && cursor !== null) {
      state = cursor.kind === 'moss-live-merge' ? cursors.get(cursor.token) : undefined
      if (!state || state.botId !== botId || state.steps !== steps || state.version !== source.version) return reset()
      cursors.delete(cursor.token)
    } else state = { botId, steps, version: source.version, buffer: [], next: undefined, ended: false, voiceBefore: null }
    const voice = state.voiceBefore ? source.rows.filter(row => compare(orderOf(row), state.voiceBefore) < 0) : source.rows
    const output = []
    let fetched = 0
    while (output.length < limit) {
      if (!state.buffer.length && !state.ended) {
        if (fetched >= maxPageFetches) break
        const page = await basePage(botId, state.next, steps)
        if (rt.mossLiveHistoryVersion(botId) !== state.version) return reset()
        if (!Array.isArray(page.items) || page.items.length > maxBufferedItems || Buffer.byteLength(JSON.stringify(page.items)) > maxBufferedBytes
          || (page.cursor !== null && (typeof page.cursor !== 'object' || Array.isArray(page.cursor)))) return reset()
        state.sessionId ??= page.sessionId
        const items = page.items.map(item => ({ ...item }))
        for (let i = 0; i < items.length; i++) {
          const ownTime = Number.isFinite(items[i].time) ? items[i].time : undefined
          const nextTime = items.slice(i + 1).find(item => Number.isFinite(item.time))?.time
          const previousTime = items[i - 1]?.mergeTime
          items[i].mergeTime = ownTime ?? previousTime ?? nextTime ?? 0
        }
        state.buffer = items; state.next = page.cursor; state.ended = page.cursor === null; fetched++
        if (!state.buffer.length && !state.ended) continue
      }
      const native = state.buffer.at(-1); const spoken = voice.at(-1)
      if (!native && !spoken) break
      if (native && (!spoken || native.mergeTime >= spoken.receivedAt)) {
        state.buffer.pop(); const { mergeTime: _time, ...item } = native; output.push(item)
      } else {
        voice.pop(); state.voiceBefore = orderOf(spoken); output.push(itemOf(spoken))
      }
    }
    if (rt.mossLiveHistoryVersion(botId) !== state.version) return reset()
    const more = state.buffer.length > 0 || !state.ended || voice.length > 0
    let next = null
    if (more) {
      const token = randomUUID(); state.until = now() + ttlMs; cursors.set(token, state)
      while (cursors.size > maxCursors) cursors.delete(cursors.keys().next().value)
      next = { kind: 'moss-live-merge', token }
    }
    return { sessionId: state.sessionId, items: output.reverse(), cursor: next, reset: false }
  }
  return async (...args) => {
    if (inFlight >= maxRequests) return { items: [], cursor: null, reset: true }
    inFlight++
    try { return await run(...args) } finally { inFlight-- }
  }
}
