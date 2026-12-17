import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { install } from '../src/host/moss-live-history.js'
import { install as installLedger } from '../src/host/ledger.js'

const config = { botId: 'bot', voiceId: 'voice', instructions: '' }
const event = (action, data) => ({ action, data })
function fixture(options = {}) {
  const records = []
  const durable = new Set()
  const adoptions = []
  const rt = {
    state: { bots: { bot: { id: 'bot', sessionId: 'chat' } } },
    chatOwners: new Map([['chat', 'bot']]), readOnly: () => undefined,
    onAdopted: listener => { adoptions.push(listener); return () => {} },
    botOf(id) { return this.state.bots[id] }, chatOf(id) { return this.botOf(id)?.sessionId },
    ledger: { records: () => records, lastSeq: () => records.at(-1)?.seq ?? 0,
      append(_book, row) { records.push(row); return row },
      async flush() { if (options.flush) await options.flush(); for (const row of records) durable.add(row) },
      isPersisted: (_book, row) => durable.has(row) },
  }
  install(rt, options.limits)
  return { rt, records, durable, adopt: () => { for (const listener of adoptions) listener() },
    open: (extra = {}) => rt.openMossLiveHistory({ botId: 'bot', chatSessionId: 'chat', sessionId: null, config, ...extra }) }
}
function ready(handle) {
  handle.server(event('session_attached', { session_id: 'moss', memory_scope: 'session', delegation: 'client' }))
  handle.server(event('voice_changed', { name: 'voice' }))
  handle.server(event('session.updated', { error: '' }))
  handle.server(event('media.configured', { error: '', playback: 'client', input_audio: { format: 'pcm16', sample_rate: 16000, channels: 1 }, output_audio: { format: 'pcm16', sample_rate: 48000, channels: 1 } }))
}
test('only admitted own-chat handles persist stable ASR revisions and ignore forged sources', async () => {
  const f = fixture(); const h = f.open(); ready(h)
  assert.throws(() => f.open({ chatSessionId: 'other' }))
  h.client(event('input.transcript.done', { turn: 9, text: 'forged' }))
  h.server(event('input.transcript.done', { turn: 1, text: 'first' }))
  h.server(event('input.transcript.revised', { turn: 1, previous: 'wrong', text: 'forged' }))
  h.server(event('input.transcript.revised', { turn: 1, previous: 'first', text: 'correct' }))
  await h.flush()
  assert.deepEqual(f.rt.mossLiveHistoryRows('bot').map(r => [r.text, r.version, r.seq]), [['correct', 2, 2]])
  assert.equal(f.records[0].source, 'moss-live-host')
  assert.equal(f.records[0].mossSessionId, 'moss')
  assert.equal(JSON.stringify(f.records).includes('generatedText'), false)
})
test('typed text requires matching upstream echo, never a client assertion', async () => {
  const f = fixture(); const h = f.open(); ready(h)
  const item = { id: 'typed-1', type: 'message', role: 'user', content: 'typed text' }
  h.client({ action: 'conversation.item.create', item })
  h.client(event('conversation.item.created', { item }))
  h.server(event('conversation.item.created', { item: { ...item, content: 'wrong' } }))
  await h.flush(); assert.equal(f.rt.mossLiveHistoryRows('bot').length, 0)
  h.server(event('conversation.item.created', { item }))
  await h.flush(); assert.equal(f.rt.mossLiveHistoryRows('bot')[0].text, 'typed text')
})
test('official typed receipt without content confirms only a matching pending user item', async () => {
  const f = fixture(); const h = f.open(); ready(h)
  const item = { id: 'typed-official', type: 'message', role: 'user', content: 'trusted pending text' }
  h.client({ action: 'conversation.item.create', item })
  h.server(event('conversation.item.created', { item: { id: item.id, type: 'message', role: 'assistant' } }))
  await h.flush(); assert.equal(f.records.length, 0)
  h.server(event('conversation.item.created', { item: { id: item.id, type: 'message', role: 'user' } }))
  await h.close(); assert.equal(f.rt.mossLiveHistoryRows('bot')[0].text, item.content)
})
test('optional call time zone is validated and retained on revisions without guessed defaults', async () => {
  const f = fixture(); assert.throws(() => f.open({ timeZone: 'made-up/not-a-zone' }))
  const h = f.open({ timeZone: 'America/Tijuana' }); ready(h)
  h.server(event('input.transcript.done', { turn: 1, text: 'today' }))
  h.server(event('input.transcript.revised', { turn: 1, previous: 'today', text: 'tomorrow' }))
  await h.close(); assert.ok(f.records.every(row => row.timeZone === 'America/Tijuana'))
  assert.equal(f.records[0].receivedAt, f.records[1].receivedAt)
  assert.throws(() => f.open({ callId: h.callId, sessionId: 'moss', timeZone: 'UTC' }))
  const unknown = f.open(); ready(unknown)
  unknown.server(event('input.transcript.done', { turn: 1, text: 'unknown local day' })); await unknown.close()
  assert.equal(f.records.at(-1).timeZone, undefined)
})
test('generated text is not heard; only actual playback or authoritative interruption is retained', async () => {
  const f = fixture(); const h = f.open(); ready(h)
  h.server(event('response.created', { run_id: 'r', turn_id: 't', kind: 'speech' }))
  h.server(event('output.transcript.done', { run_id: 'r', turn_id: 't', text: 'not yet heard' }))
  await h.flush(); assert.equal(f.rt.mossLiveHistoryRows('bot').length, 0)
  h.server(event('response.audio.context', { run_id: 'r', turn_id: 't', chunk_id: 'c' }))
  h.audio(new Uint8Array(9600))
  h.server(event('response.audio.done', { run_id: 'r', turn_id: 't' }))
  h.client({ action: 'playback.chunk.completed', run_id: 'r', turn_id: 't', chunk_id: 'c' })
  await h.flush(); assert.equal(f.rt.mossLiveHistoryRows('bot')[0].text, 'not yet heard')
  h.server(event('response.interrupted', { run_id: 'r', turn_id: 't', text: 'heard prefix' }))
  await h.flush(); assert.equal(f.rt.mossLiveHistoryRows('bot')[0].text, 'heard prefix')
})
test('pending revisions invalidate synchronous version before durability and notify only after persistence', async () => {
  let release; const f = fixture({ flush: () => new Promise(resolve => { release = resolve }) })
  const h = f.open(); ready(h); const notices = []
  f.rt.onMossLiveHistoryDurable(row => notices.push(row))
  const before = f.rt.mossLiveHistoryVersion('bot')
  h.server(event('input.transcript.done', { turn: 1, text: 'pending' }))
  assert.notEqual(f.rt.mossLiveHistoryVersion('bot'), before)
  await Promise.resolve(); await Promise.resolve()
  assert.equal(f.rt.mossLiveHistoryRows('bot').length, 0); assert.equal(notices.length, 0)
  release(); await h.flush()
  assert.deepEqual(notices, [{ botId: 'bot', seq: 1, callId: h.callId }])
})
test('revoked scope fails closed including queued writes and version token', async () => {
  const f = fixture(); const h = f.open(); ready(h)
  h.server(event('input.transcript.done', { turn: 1, text: 'must not write' }))
  f.rt.chatOwners.delete('chat')
  assert.equal(f.rt.mossLiveHistoryVersion('bot'), undefined)
  await h.flush()
  assert.equal(f.records.length, 0)
})
test('failed durability never advances readable state or durable notification', async () => {
  const f = fixture({ flush: async () => { throw new Error('disk failed') } }); const h = f.open(); ready(h)
  let notifications = 0; f.rt.onMossLiveHistoryDurable(() => notifications++)
  h.server(event('input.transcript.done', { turn: 1, text: 'unwritten' }))
  await assert.rejects(h.flush(), /disk failed/)
  assert.equal(f.rt.mossLiveHistoryRows('bot').length, 0); assert.equal(notifications, 0)
})
test('same-call resume deduplicates rows and retains revision CAS', async () => {
  const f = fixture(); let h = f.open(); ready(h)
  h.server(event('input.transcript.done', { turn: 1, text: 'first' })); await h.close()
  h = f.open({ callId: h.callId, sessionId: 'moss' }); ready(h)
  h.server(event('input.transcript.done', { turn: 1, text: 'first' }))
  h.server(event('input.transcript.revised', { turn: 1, previous: 'first', text: 'next' }))
  await h.flush(); assert.equal(f.records.length, 2)
  assert.equal(f.rt.mossLiveHistoryRows('bot')[0].text, 'next')
})
test('isolated real ledger reconstructs latest rows and rejects foreign sources after restart', async t => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-moss-history-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const a = fixture(); a.rt.home = home; a.rt.warn = () => {}; installLedger(a.rt); install(a.rt)
  const h = a.open(); ready(h); h.server(event('input.transcript.done', { turn: 1, text: 'disk' })); await h.close()
  a.rt.ledger.append('voice-bot', { seq: 2, source: 'renderer', text: 'forged' }); await a.rt.ledger.flush('voice-bot')
  const b = fixture(); b.rt.home = home; b.rt.warn = () => {}; installLedger(b.rt); install(b.rt)
  assert.equal(b.rt.mossLiveHistoryRows('bot')[0].text, 'disk')
  const resumed = b.open({ callId: h.callId, sessionId: 'moss' }); ready(resumed)
  resumed.server(event('input.transcript.revised', { turn: 1, previous: 'disk', text: 'revised disk' }))
  await resumed.close(); assert.equal(b.rt.mossLiveHistoryRows('bot')[0].version, 2)
})
test('flush retains partial user input, while per-call bounds close the observer', async () => {
  const f = fixture({ limits: { maxRows: 1, maxTextBytes: 8 } }); const h = f.open(); ready(h)
  h.server(event('input.transcript.updated', { turn: 1, text: 'partial' })); await h.flush()
  assert.equal(f.rt.mossLiveHistoryRows('bot')[0].stable, false)
  h.server(event('input.transcript.done', { turn: 2, text: 'overflow' }))
  h.server(event('input.transcript.done', { turn: 1, text: 'late' }))
  await h.flush(); assert.equal(f.rt.mossLiveHistoryRows('bot')[0].text, 'partial')
})
test('per-book concurrent calls serialize sequence allocation and row identities stay independent', async () => {
  const f = fixture(); const a = f.open(); const b = f.open(); ready(a); ready(b)
  a.server(event('input.transcript.done', { turn: 1, text: 'a' }))
  b.server(event('input.transcript.done', { turn: 1, text: 'b' }))
  await Promise.all([a.close(), b.close()])
  assert.deepEqual(f.records.map(row => row.seq), [1, 2])
  assert.deepEqual(f.rt.mossLiveHistoryRows('bot').map(row => row.text), ['a', 'b'])
  assert.deepEqual(f.rt.mossLiveHistoryRows('bot', { limit: 0 }), [])
})
test('old handles cannot deactivate a resumed call or overwrite its input', async () => {
  const f = fixture(); const a = f.open(); ready(a)
  a.server(event('input.transcript.done', { turn: 1, text: 'first' })); await a.close()
  const b = f.open({ callId: a.callId, sessionId: 'moss' }); ready(b)
  await a.close()
  assert.throws(() => f.open({ callId: a.callId, sessionId: 'moss' }))
  a.server(event('input.transcript.revised', { turn: 1, previous: 'first', text: 'stale' }))
  b.server(event('input.transcript.revised', { turn: 1, previous: 'first', text: 'current' }))
  await b.close(); assert.equal(f.rt.mossLiveHistoryRows('bot')[0].text, 'current')
})
test('queued byte pressure closes observation without storing an oversized pending row', async () => {
  const f = fixture({ limits: { maxQueuedBytes: 16 } }); const h = f.open(); ready(h)
  h.server(event('input.transcript.done', { turn: 1, text: 'too large for queue' }))
  await h.flush(); assert.equal(f.records.length, 0)
})
test('readonly and deleted Bot scopes cannot open or read history', async () => {
  const f = fixture(); const h = f.open(); ready(h)
  h.server(event('input.transcript.done', { turn: 1, text: 'private' })); await h.close()
  f.rt.readOnly = () => 'readonly'
  assert.throws(() => f.open()); assert.deepEqual(f.rt.mossLiveHistoryRows('bot'), [])
  assert.equal(f.rt.mossLiveHistoryVersion('bot'), undefined)
  f.rt.readOnly = () => undefined; delete f.rt.state.bots.bot
  assert.throws(() => f.open()); assert.deepEqual(f.rt.mossLiveHistoryRows('bot'), [])
})
test('same-call restart reconstructs input CAS and cannot republish generated assistant text as heard', async () => {
  const f = fixture(); const a = f.open(); ready(a)
  a.server(event('response.created', { run_id: 'r', turn_id: 't', kind: 'speech' }))
  a.server(event('response.interrupted', { run_id: 'r', turn_id: 't', text: 'heard' })); await a.close()
  install(f.rt)
  const b = f.open({ callId: a.callId, sessionId: 'moss' }); ready(b)
  b.server(event('response.created', { run_id: 'r', turn_id: 't', kind: 'speech' }))
  b.server(event('output.transcript.done', { run_id: 'r', turn_id: 't', text: 'unheard replay' }))
  b.server(event('response.interrupted', { run_id: 'r', turn_id: 't', text: 'replayed forged' }))
  await b.close(); assert.equal(f.rt.mossLiveHistoryRows('bot')[0].text, 'heard')
  assert.equal(f.records.length, 1)
})
test('a valid pending CAS revision invalidates a durable snapshot before its write settles', async () => {
  let blocked = false; let release
  const f = fixture({ flush: () => blocked ? new Promise(resolve => { release = resolve }) : Promise.resolve() })
  const h = f.open(); ready(h)
  h.server(event('input.transcript.done', { turn: 1, text: 'original' })); await h.flush()
  const originalVersion = f.rt.mossLiveHistoryVersion('bot')
  h.server(event('input.transcript.revised', { turn: 1, previous: 'wrong', text: 'forged' }))
  assert.equal(f.rt.mossLiveHistoryVersion('bot'), originalVersion)
  blocked = true
  h.server(event('input.transcript.revised', { turn: 1, previous: 'original', text: 'corrected' }))
  assert.equal(f.rt.mossLiveHistoryVersion('bot'), undefined)
  await Promise.resolve(); await Promise.resolve()
  assert.equal(f.rt.mossLiveHistoryRows('bot')[0].text, 'original')
  release(); await h.flush()
  assert.equal(f.rt.mossLiveHistoryRows('bot')[0].text, 'corrected')
  assert.notEqual(f.rt.mossLiveHistoryVersion('bot'), undefined)
  assert.notEqual(f.rt.mossLiveHistoryVersion('bot'), originalVersion)
  assert.equal(f.records[0].receivedAt, f.records[1].receivedAt)
})
test('automatic chat rollover preserves continuous Bot voice history with optional explicit filtering', async () => {
  const f = fixture(); const h = f.open(); ready(h)
  h.server(event('input.transcript.done', { turn: 1, text: 'previous part' })); await h.close()
  const before = f.rt.mossLiveHistoryVersion('bot')
  f.rt.state.bots.bot.sessionId = 'next-chat'; f.rt.chatOwners.set('next-chat', 'bot')
  assert.equal(f.rt.mossLiveHistoryRows('bot')[0].text, 'previous part')
  assert.equal(f.rt.mossLiveHistoryRows('bot', { chatSessionId: 'chat' })[0].text, 'previous part')
  assert.deepEqual(f.rt.mossLiveHistoryRows('bot', { chatSessionId: 'next-chat' }), [])
  assert.notEqual(f.rt.mossLiveHistoryVersion('bot'), before)
})
test('host audio frame boundary matches transport, cumulative pressure fails visibly, playback frees budget', async () => {
  const f = fixture({ limits: { maxAudioQueuedBytes: 2 * 1024 * 1024 } }); let errors = 0
  const h = f.open({ onError: () => errors++ }); ready(h)
  h.server(event('response.created', { run_id: 'r', turn_id: 't', kind: 'speech' }))
  h.server(event('response.audio.context', { run_id: 'r', turn_id: 't', chunk_id: 'c' }))
  assert.equal(h.audio(new Uint8Array(2 * 1024 * 1024)), true)
  h.client({ action: 'playback.chunk.completed', run_id: 'r', turn_id: 't', chunk_id: 'c' })
  h.server(event('response.audio.context', { run_id: 'r', turn_id: 't', chunk_id: 'c2' }))
  assert.equal(h.audio(new Uint8Array(2 * 1024 * 1024)), true)
  h.server(event('response.audio.context', { run_id: 'r', turn_id: 't', chunk_id: 'c3' }))
  assert.equal(h.audio(new Uint8Array(2)), false)
  assert.equal(h.closed, true); assert.equal(h.error, 'history-unavailable'); assert.equal(errors, 1)
  assert.equal(h.server(event('input.transcript.done', { turn: 1, text: 'late' })), false)
  await h.flush(); assert.equal(f.records.length, 0)
})
test('effective-revision paging drains oldest backlog without latest-window truncation', async () => {
  const f = fixture(); const h = f.open(); ready(h)
  for (let turn = 1; turn <= 5; turn++) h.server(event('input.transcript.done', { turn, text: `row ${turn}` }))
  h.server(event('input.transcript.revised', { turn: 1, previous: 'row 1', text: 'revised first' }))
  await h.close()
  let page = f.rt.mossLiveHistoryPage('bot', { limit: 2 })
  assert.deepEqual(page.rows.map(row => row.seq), [2, 3]); assert.equal(page.more, true)
  page = f.rt.mossLiveHistoryPage('bot', { limit: 2, afterSeq: page.rows.at(-1).seq })
  assert.deepEqual(page.rows.map(row => row.seq), [4, 5]); assert.equal(page.more, true)
  page = f.rt.mossLiveHistoryPage('bot', { limit: 2, afterSeq: page.rows.at(-1).seq })
  assert.deepEqual(page.rows.map(row => row.seq), [6]); assert.equal(page.rows[0].text, 'revised first'); assert.equal(page.more, false)
  assert.deepEqual(f.rt.mossLiveHistoryPage('bot', { chatSessionId: 'other' }), { rows: [], more: false })
  assert.throws(() => f.rt.mossLiveHistoryPage('bot', { limit: 0 }))
  f.rt.readOnly = () => 'readonly'
  assert.deepEqual(f.rt.mossLiveHistoryPage('bot'), { rows: [], more: false })
})
test('adoption clears cached source and revokes old-generation handles even when Bot/chat IDs match', async () => {
  const f = fixture(); let errors = 0; const h = f.open({ onError: () => errors++ }); ready(h)
  h.server(event('input.transcript.done', { turn: 1, text: 'old ledger' })); await h.flush()
  const before = f.rt.mossLiveHistoryVersion('bot')
  h.server(event('input.transcript.done', { turn: 2, text: 'queued old identity' }))
  f.records.length = 0; f.durable.clear(); f.adopt()
  assert.equal(errors, 1); assert.equal(h.closed, true)
  assert.equal(h.server(event('input.transcript.done', { turn: 3, text: 'stale handle' })), false)
  await h.flush(); assert.equal(f.records.length, 0)
  assert.equal(f.rt.mossLiveHistoryVersion('bot'), undefined)
  assert.deepEqual(f.rt.mossLiveHistoryRows('bot'), [])
  assert.notEqual(f.rt.mossLiveHistoryVersion('bot'), before)
  const next = f.open(); ready(next)
  next.server(event('input.transcript.done', { turn: 1, text: 'new ledger' })); await next.close()
  assert.equal(f.rt.mossLiveHistoryRows('bot')[0].text, 'new ledger')
})
test('adoption during an existing durability barrier never publishes an old-generation source notification', async () => {
  let release; const f = fixture({ flush: () => new Promise(resolve => { release = resolve }) })
  const h = f.open(); ready(h); let notices = 0
  f.rt.onMossLiveHistoryDurable(() => notices++)
  h.server(event('input.transcript.done', { turn: 1, text: 'already appending' }))
  await Promise.resolve(); await Promise.resolve()
  assert.equal(f.records.length, 1)
  f.adopt(); release(); await h.flush()
  assert.equal(notices, 0); assert.equal(h.closed, true)
  assert.equal(f.rt.mossLiveHistoryVersion('bot'), undefined)
})
test('memory source anchor checks latest stable row and fails closed across pending revisions', async () => {
  const f = fixture(); assert.equal(f.rt.mossLiveMemorySourceCurrent('ordinary source'), true)
  assert.equal(f.rt.mossLiveMemorySourceCurrent('voice bot / call unknown / row input:1 v1'), false)
  const h = f.open(); ready(h)
  h.server(event('input.transcript.done', { turn: 1, text: 'first' })); await h.flush()
  const source = `voice bot / call ${h.callId} / row input:1 v1`
  assert.equal(f.rt.mossLiveMemorySourceCurrent(source), true)
  h.server(event('input.transcript.revised', { turn: 1, previous: 'first', text: 'revised' }))
  assert.equal(f.rt.mossLiveMemorySourceCurrent(source), false)
  await h.close(); assert.equal(f.rt.mossLiveMemorySourceCurrent(source), false)
  assert.equal(f.rt.mossLiveMemorySourceCurrent(source.slice(0, -1) + '2'), true)
})
test('complete batch evidence validates every stable user revision, not only its final row', async () => {
  const f = fixture(); const h = f.open(); ready(h)
  h.server(event('input.transcript.done', { turn: 1, text: 'first' }))
  h.server(event('input.transcript.done', { turn: 2, text: 'second' })); await h.flush()
  const source = rows => `voice-evidence:${Buffer.from(JSON.stringify({ botId: 'bot', rows })).toString('base64url')}`
  const refs = [1, 2].map(turn => ({ callId: h.callId, id: `input:${turn}`, version: 1 }))
  assert.equal(f.rt.mossLiveMemorySourceCurrent(source(refs)), true)
  assert.equal(f.rt.mossLiveMemorySourceCurrent(source([])), false)
  assert.equal(f.rt.mossLiveMemorySourceCurrent('voice-evidence:not-base64%%%'), false)
  h.server(event('input.transcript.revised', { turn: 1, previous: 'first', text: 'corrected first' }))
  assert.equal(f.rt.mossLiveMemorySourceCurrent(source(refs)), false)
  await h.close(); assert.equal(f.rt.mossLiveMemorySourceCurrent(source(refs)), false)
  assert.equal(f.rt.mossLiveMemorySourceCurrent(source([{ ...refs[0], version: 2 }, refs[1]])), true)
})
