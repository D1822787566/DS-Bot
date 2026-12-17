import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMossLiveChatPager, install, mossLiveAnchor } from '../src/host/moss-live-chat.js'
import { install as installHistory } from '../src/host/moss-live-history.js'
import { install as installLedger } from '../src/host/ledger.js'

const voice = (seq, text = `row ${seq}`, extra = {}) => ({ seq, source: 'moss-live-host', botId: 'bot', chatSessionId: 'chat',
  mossSessionId: 'moss', callId: 'call', id: `input:${seq}`, version: 1, role: seq % 2 ? 'user' : 'assistant',
  text, stable: true, interrupted: false, receivedAt: seq * 1000, ...extra })
function fixture(rows = []) {
  let version = 'epoch-1'; let reads = 0
  const rt = {
    mossLiveHistoryVersion: () => version,
    mossLiveHistoryPage(_bot, { afterSeq = 0, limit }) {
      reads++; const pending = rows.filter(row => row.seq > afterSeq).sort((a, b) => a.seq - b.seq)
      return { rows: pending.slice(0, limit), more: pending.length > limit }
    },
    clock: time => `time-${time}`,
    eventsBackwards() { assert.fail('native voice history must not read or fabricate DSH events') },
  }
  install(rt)
  return { rt, rows, changed: () => { version += '-next' }, pending: () => { version = undefined }, get reads() { return reads } }
}
test('voice-only pages use independent anchors and retain stable chronological ordering', () => {
  const f = fixture([voice(1), voice(2), voice(3), voice(4), voice(5)])
  const a = f.rt.mossLiveChatPage('bot', { limit: 2 })
  assert.deepEqual(a.items.map(row => row.text), ['row 4', 'row 5']); assert.ok(a.cursor)
  assert.equal(a.items[0].seq, undefined); assert.equal(a.items[0].turn, undefined)
  assert.equal(a.items[0].kind, 'bot'); assert.equal(a.items[1].kind, 'user')
  const b = f.rt.mossLiveChatPage('bot', { limit: 2, cursor: a.cursor })
  const c = f.rt.mossLiveChatPage('bot', { limit: 2, cursor: b.cursor })
  assert.deepEqual([...c.items, ...b.items, ...a.items].map(row => row.text), ['row 1', 'row 2', 'row 3', 'row 4', 'row 5'])
  assert.equal(c.cursor, null)
})
test('revisions preserve original placement and invalidate stale pagination rather than duplicating rows', () => {
  const f = fixture([voice(1), voice(2), voice(3)])
  const page = f.rt.mossLiveChatPage('bot', { limit: 1 })
  f.rows[0] = voice(4, 'corrected original', { receivedAt: 1000, id: 'input:1', version: 2 }); f.changed()
  const stale = f.rt.mossLiveChatPage('bot', { limit: 1, cursor: page.cursor })
  assert.equal(stale.reset, true); assert.deepEqual(stale.items, [])
  const fresh = f.rt.mossLiveChatPage('bot', { limit: 3 })
  assert.deepEqual(fresh.items.map(row => row.text), ['corrected original', 'row 2', 'row 3'])
})
test('anchor around and character offsets read latest effective revisions without DSH seq aliases', () => {
  const row = voice(5, 'x'.repeat(6000), { callId: 'c'.repeat(80), id: 'input:"long-anchor"' })
  const f = fixture([voice(1), row]); const anchor = mossLiveAnchor(row)
  assert.ok(anchor.length > 40)
  const first = f.rt.mossLiveChatQuery('bot', { around: anchor })
  assert.equal(first.exact, true); assert.match(first.lines.at(-1), /offset: 4096/)
  const next = f.rt.mossLiveChatQuery('bot', { around: anchor, offset: 4096 })
  assert.equal(next.continued, true); assert.equal(next.rows.length, 1)
  assert.match(next.lines[0], /4096–6000 of 6000/)
  assert.equal(f.rt.mossLiveChatQuery('bot', { around: 'part 2 #1234' }).error, 'Not a voice anchor.')
})
test('search prefers all words, falls back to best partial matches, and scope restricts private parts', () => {
  const f = fixture([voice(1, 'red bird'), voice(2, 'blue bird'), voice(3, 'red fish', { chatSessionId: 'past' })])
  assert.deepEqual(f.rt.mossLiveChatQuery('bot', { query: 'red bird' }).rows.map(row => row.text), ['red bird'])
  const partial = f.rt.mossLiveChatQuery('bot', { query: 'missing bird' })
  assert.equal(partial.every, false); assert.equal(partial.rows.length, 2)
  assert.deepEqual(f.rt.mossLiveChatQuery('bot', { chatSessionIds: ['past'] }).rows.map(row => row.text), ['red fish'])
})
test('version, bot, and explicit scope bind cursors; pending source refuses a misleading stable page', () => {
  const f = fixture([voice(1), voice(2), voice(3)])
  const page = f.rt.mossLiveChatPage('bot', { limit: 1, chatSessionIds: ['chat'] })
  assert.equal(f.rt.mossLiveChatPage('other', { cursor: page.cursor }).reset, true)
  assert.equal(f.rt.mossLiveChatPage('bot', { cursor: page.cursor, chatSessionIds: ['other'] }).reset, true)
  f.pending()
  assert.equal(f.rt.mossLiveChatPage('bot', { cursor: page.cursor }).reset, true)
  assert.equal(f.rt.mossLiveChatQuery('bot').unavailable, true)
})
test('journal backlog beyond one page remains queryable and equal timestamps use deterministic IDs', () => {
  const rows = Array.from({ length: 520 }, (_, i) => voice(i + 1, `message ${i + 1}`))
  rows[0].text = 'unique original message'
  rows[518].receivedAt = rows[519].receivedAt
  const f = fixture(rows)
  const result = f.rt.mossLiveChatQuery('bot', { query: 'unique original', limit: 50 })
  assert.ok(result.rows.some(row => row.voice.id === 'input:1')); assert.ok(f.reads >= 2)
  assert.deepEqual(f.rt.mossLiveChatPage('bot', { limit: 2 }).items.map(item => item.voice.id), ['input:519', 'input:520'])
  assert.throws(() => f.rt.mossLiveChatPage('bot', { limit: 0 }))
})
test('bounded merge pages consume only needed DSH batches and never repeat or skip either source', async () => {
  const f = fixture([voice(1, 'v1'), voice(3, 'v3'), voice(5, 'v5')]); const calls = []
  const base = async (_bot, cursor) => {
    calls.push(cursor)
    return cursor === undefined
      ? { sessionId: 'chat', items: [{ kind: 'user', text: 'd4', time: 4000 }, { kind: 'bot', text: 'd6', time: 6000 }], cursor: { beforeSeq: 4 } }
      : { sessionId: 'chat', items: [{ kind: 'user', text: 'd0', time: 0 }, { kind: 'bot', text: 'd2', time: 2000 }], cursor: null }
  }
  const page = createMossLiveChatPager(f.rt, base, { limit: 2 })
  const a = await page('bot'); assert.equal(calls.length, 1)
  assert.deepEqual(a.items.map(row => row.text), ['v5', 'd6'])
  const b = await page('bot', a.cursor); assert.equal(calls.length, 2)
  assert.deepEqual(b.items.map(row => row.text), ['v3', 'd4'])
  const c = await page('bot', b.cursor)
  const d = await page('bot', c.cursor)
  assert.deepEqual([...d.items, ...c.items, ...b.items, ...a.items].map(row => row.text), ['d0', 'v1', 'd2', 'v3', 'd4', 'v5', 'd6'])
  assert.equal(calls.length, 2); assert.equal(d.cursor, null)
  assert.equal((await page('bot', a.cursor)).reset, true)
})
test('merge cursors bind bot, steps, source revision, TTL and bounded cursor storage', async () => {
  const f = fixture([voice(1), voice(2), voice(3)]); let now = 0
  const page = createMossLiveChatPager(f.rt, async () => ({ items: [], cursor: null }), { limit: 1, maxCursors: 1, ttlMs: 10, now: () => now })
  const a = await page('bot')
  assert.equal((await page('other', a.cursor)).reset, true)
  assert.equal((await page('bot', a.cursor, true)).reset, true)
  const b = await page('bot')
  assert.equal((await page('bot', a.cursor)).reset, true)
  now = 11; assert.equal((await page('bot', b.cursor)).reset, true)
  now = 12; const c = await page('bot'); f.changed()
  assert.equal((await page('bot', c.cursor)).reset, true)
})
test('merge resets instead of publishing a stale snapshot if voice changes during DSH IO', async () => {
  const f = fixture([voice(1)])
  const page = createMossLiveChatPager(f.rt, async () => { f.changed(); return { items: [{ text: 'dsh', time: 2 }], cursor: null } })
  assert.deepEqual(await page('bot'), { items: [], cursor: null, reset: true })
})
test('empty DSH pages obey per-request IO budget while retaining the native cursor', async () => {
  const f = fixture([voice(1)]); let calls = 0
  const page = createMossLiveChatPager(f.rt, async (_bot, cursor) => {
    calls++; return { items: [], cursor: (cursor?.part ?? 0) < 4 ? { part: (cursor?.part ?? 0) + 1 } : null }
  }, { limit: 2, maxPageFetches: 2 })
  const a = await page('bot'); assert.equal(calls, 2); assert.ok(a.cursor)
  const b = await page('bot', a.cursor); assert.equal(calls, 4); assert.ok(b.cursor)
  const c = await page('bot', b.cursor); assert.equal(calls, 5)
  assert.equal(c.items[0].text, 'row 1'); assert.equal(c.cursor, null)
})
test('oversized DSH buffers and concurrent requests fail closed without unbounded retained state', async () => {
  const f = fixture([voice(1)])
  const oversized = createMossLiveChatPager(f.rt, async () => ({ items: [{ text: 'x'.repeat(200) }], cursor: null }), { maxBufferedBytes: 100 })
  assert.equal((await oversized('bot')).reset, true)
  let release
  const page = createMossLiveChatPager(f.rt, () => new Promise(resolve => { release = resolve }), { maxRequests: 1 })
  const first = page('bot')
  assert.equal((await page('bot')).reset, true)
  release({ items: [], cursor: null }); assert.equal((await first).reset, false)
})
test('isolated real ledger revisions stay discoverable through native anchors without a DSH index', async t => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-moss-chat-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const rt = { home, warn: () => {}, readOnly: () => undefined, botOf: id => id === 'bot' ? { id } : undefined,
    chatOf: () => 'chat', chatOwners: new Map([['chat', 'bot']]), clock: String }
  installLedger(rt); installHistory(rt); install(rt)
  const h = rt.openMossLiveHistory({ botId: 'bot', chatSessionId: 'chat', config: { botId: 'bot', voiceId: 'voice' } })
  const send = (action, data) => h.server({ action, data })
  send('session_attached', { session_id: 'moss', memory_scope: 'session', delegation: 'client' })
  send('voice_changed', { name: 'voice' }); send('session.updated', { error: '' })
  send('media.configured', { error: '', playback: 'client', input_audio: { format: 'pcm16', sample_rate: 16000, channels: 1 }, output_audio: { format: 'pcm16', sample_rate: 48000, channels: 1 } })
  send('input.transcript.done', { turn: 1, text: 'old name' })
  send('input.transcript.revised', { turn: 1, previous: 'old name', text: 'correct name' })
  await h.close()
  const found = rt.mossLiveChatQuery('bot', { query: 'correct name' })
  assert.equal(found.rows.length, 1); assert.equal(found.rows[0].voice.version, 2)
  const around = rt.mossLiveChatQuery('bot', { around: found.rows[0].anchor })
  assert.equal(around.exact, true); assert.match(around.lines[0], /correct name/)
  assert.doesNotMatch(around.lines[0], /part \d+ #/)
})
