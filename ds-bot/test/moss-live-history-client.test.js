import assert from 'node:assert/strict'
import { test } from 'node:test'

import { createMossLiveHistoryReader, mergeMossLiveDisplayRows } from '../src/client/moss-live-history.js'
const row = (id, seq, overrides = {}) => ({ source: 'moss-live-host', botId: 'bot', chatSessionId: 'chat', callId: 'call', id, seq, version: 1, role: 'user', text: id, receivedAt: seq * 1000, interrupted: false, ...overrides })
const version = count => JSON.stringify(['host', 'chat', count])

test('voice history reader pages forwards beyond 512 and updates an original display position', async () => {
  assert.equal(typeof createMossLiveHistoryReader, 'function')
  let journal = Array.from({ length: 600 }, (_, index) => row(String(index), index + 1))
  const requests = []
  const reader = createMossLiveHistoryReader({ botId: 'bot', read: async request => { requests.push(request); const rows = journal.filter(row => row.seq > request.afterSeq); return { rows: rows.slice(0, request.limit), more: rows.length > request.limit, version: version(journal.length) } } })
  await reader.refresh()
  assert.equal(reader.snapshot().rows.length, 600)
  assert.ok(requests.length >= 5)
  journal = [...journal, row('0', 601, { version: 2, text: 'revised', receivedAt: 601000 })]
  await reader.refresh()
  const result = reader.snapshot().rows
  assert.equal(result.length, 600)
  assert.equal(result[0].text, 'revised')
  assert.equal(result[0].time, 1000)
  assert.ok(result.every(row => row.kind === 'moss-live' && !('seq' in row) && !('turn' in row)))
})

test('pending version preserves the prior diagram and cursor; stale Bot replies cannot publish', async () => {
  let pendingVersion = false
  const requests = []
  const reader = createMossLiveHistoryReader({ botId: 'bot', read: async request => { requests.push(request); return { rows: [row(pendingVersion ? 'new' : 'old', pendingVersion ? 2 : 1)], more: false, version: pendingVersion ? undefined : version(1) } } })
  await reader.refresh()
  pendingVersion = true; await reader.refresh(); await reader.refresh()
  assert.equal(reader.snapshot().rows[0].text, 'old')
  assert.equal(requests.at(-1).afterSeq, 1)
  const late = Promise.withResolvers()
  const stopped = createMossLiveHistoryReader({ botId: 'other', read: () => late.promise })
  const work = stopped.refresh(); stopped.close(); late.resolve({ rows: [row('bad', 1, { botId: 'other' })], version: version(1), more: false }); await work
  assert.deepEqual(stopped.snapshot().rows, [])
})

test('display merge is stable, source-explicit and preserves the original native array when empty', () => {
  const native = [{ key: 'n1', kind: 'user', time: 1000 }, { key: 'n2', kind: 'assistant', time: 3000 }]
  assert.equal(mergeMossLiveDisplayRows(native, []), native)
  const voice = [{ key: 'voice:a', kind: 'moss-live', time: 2000 }]
  assert.deepEqual(mergeMossLiveDisplayRows(native, voice).map(row => row.key), ['n1', 'voice:a', 'n2'])
  assert.equal(native.length, 2)
})

test('replacement host generation reloads from zero and invalid rows never become native events', async () => {
  let generation = 'host', reads = 0
  const reader = createMossLiveHistoryReader({ botId: 'bot', read: async request => { reads++; return { rows: request.afterSeq ? [] : [row(generation, 1), row('cross-bot', 2, { botId: 'other' })], more: false, version: JSON.stringify([generation, 'chat', 1]) } } })
  await reader.refresh(); generation = 'new-host'; await reader.refresh()
  assert.equal(reader.snapshot().rows.length, 1)
  assert.equal(reader.snapshot().rows[0].text, 'new-host')
  assert.equal(reads, 3)
})
