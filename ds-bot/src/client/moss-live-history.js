import { createElement as h, useEffect, useRef, useState } from 'react'
import { call } from './api.js'

export function renderMossLiveHistoryRow({ row, UserRow, AssistantRow, sessionId, roster, mentionBots, actions, lang, openSessionFile, revealSessionFolder, bot, useUi, translate }) {
  return h('div', { 'data-message-source': 'moss-live', 'data-voice-row': row.key },
    h('div', { className: 'bt-utime' }, translate('Voice'), row.interrupted ? ` · ${translate('Interrupted')}` : ''),
    row.role === 'user'
      ? h(UserRow, { row, sessionId, roster, mentionBots, actions, lang, onOpenFile: openSessionFile, onRevealFolder: revealSessionFolder })
      : h(AssistantRow, { row: { ...row, texts: [row.text], reasoning: '', activity: [], images: [], streaming: false }, showSpeaker: true, bot, sessionId, roster, actions, useUi, lang, readOnly: true }))
}

const EMPTY = Object.freeze([])
const identity = version => {
  try { const value = JSON.parse(version); return Array.isArray(value) ? JSON.stringify(value.slice(0, 2)) : version } catch { return version }
}
const valid = (row, botId) => row?.source === 'moss-live-host' && row.botId === botId && typeof row.callId === 'string'
  && typeof row.id === 'string' && ['user', 'assistant'].includes(row.role) && typeof row.text === 'string'
  && Number.isSafeInteger(row.seq) && row.seq > 0 && Number.isSafeInteger(row.version) && row.version > 0
  && Number.isFinite(row.receivedAt) && row.receivedAt >= 0

export function createMossLiveHistoryReader({ botId, read, onChange = () => {}, pageSize = 128, pagesPerRead = 8, maxRows = 4096, maxTextBytes = 8 * 1024 * 1024 }) {
  let records = new Map(), cursor = 0, epoch = null, closed = false, pending = null
  let snapshot = { rows: EMPTY, more: false, loading: false, error: false, limited: false }
  const publish = patch => { if (!closed) { snapshot = { ...snapshot, ...patch }; onChange(snapshot) } }
  const refresh = () => {
    if (closed || snapshot.limited) return Promise.resolve()
    if (pending) return pending
    publish({ loading: true })
    pending = Promise.resolve().then(async () => {
      try {
        let next = new Map(records), after = cursor, currentEpoch = epoch, more = false, limited = false
        for (let count = 0; count < pagesPerRead; count++) {
          const page = await read({ botId, afterSeq: after, limit: pageSize })
          if (closed || typeof page?.version !== 'string') return
          const incomingEpoch = identity(page.version)
          if (currentEpoch !== null && incomingEpoch !== currentEpoch) { next = new Map(); after = 0; currentEpoch = incomingEpoch; continue }
          currentEpoch = incomingEpoch
          if (!Array.isArray(page.rows)) throw new Error('Invalid history page')
          let maximum = after
          for (const entry of page.rows) {
            if (!valid(entry, botId) || entry.seq <= after) continue
            maximum = Math.max(maximum, entry.seq)
            const key = `voice:${JSON.stringify([botId, entry.callId, entry.id])}`
            const previous = next.get(key)
            if (previous && entry.version <= previous.version) continue
            const bytes = [...next.values()].reduce((total, row) => total + row.text.length * 2, 0) - (previous?.text.length ?? 0) * 2 + entry.text.length * 2
            if ((!previous && next.size >= maxRows) || bytes > maxTextBytes) { limited = true; break }
            next.set(key, { key, source: 'moss-live-host', kind: 'moss-live', role: entry.role, text: entry.text,
              time: previous?.time ?? entry.receivedAt, version: entry.version, interrupted: entry.interrupted === true })
          }
          more = limited || page.more === true
          if (more && maximum === after) throw new Error('Voice history pagination did not advance')
          after = maximum
          if (!more || limited) break
        }
        if (closed) return
        records = next; cursor = after; epoch = currentEpoch
        publish({ rows: [...records.values()].sort((a, b) => a.time - b.time), more, limited, error: false })
      } catch { publish({ error: true }) }
      finally { publish({ loading: false }); pending = null }
    })
    return pending
  }
  return { refresh, snapshot: () => snapshot, close: () => { closed = true } }
}

export function mergeMossLiveDisplayRows(native, voice) {
  if (!voice?.length) return native
  const merged = [], queue = [...voice].sort((a, b) => a.time - b.time)
  let at = 0
  for (const row of native) {
    if (Number.isFinite(row.time)) while (at < queue.length && queue[at].time < row.time) merged.push(queue[at++])
    merged.push(row)
  }
  merged.push(...queue.slice(at))
  return merged
}

export function watchMossLiveHistory(options) {
  const reader = createMossLiveHistoryReader({ read: body => call('speech-live-history', body), ...options })
  let stopped = false, timer
  const poll = () => {
    timer = setTimeout(() => {
      const refresh = reader.snapshot().more ? Promise.resolve() : reader.refresh()
      void refresh.finally(() => { if (!stopped) poll() })
    }, 2000)
    timer.unref?.()
  }
  void reader.refresh()
  poll()
  return { ...reader, close: () => { stopped = true; clearTimeout(timer); reader.close() } }
}

export function useMossLiveHistory({ botId, enabled = true, read }) {
  const current = useRef(null)
  const [state, setState] = useState({ botId: null, rows: EMPTY, more: false, loading: false, error: false })
  useEffect(() => {
    if (!enabled || !botId || typeof read !== 'function') return undefined
    const reader = watchMossLiveHistory({ botId, read, onChange: snapshot => setState({ ...snapshot, botId }) })
    current.current = reader
    return () => { reader.close(); if (current.current === reader) current.current = null }
  }, [botId, enabled, read])
  return { ...(enabled && state.botId === botId ? state : { rows: EMPTY, more: false, loading: false, error: false }), loadMore: () => current.current?.refresh() }
}
