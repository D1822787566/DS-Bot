import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MossLiveTranscripts } from '../src/shared/moss-live/transcripts.js'

const source = { botId: 'river', sessionId: 'session-river', epoch: 1 }
const wire = (action, data) => ({ action, data })
const start = () => new MossLiveTranscripts(source)
const created = wire('response.created', { run_id: 'r1', turn_id: 't1', kind: 'speech' })
const output = (action, text, extra = {}) => wire(action, { run_id: 'r1', turn_id: 't1', text, ...extra })

test('input snapshots replace the same turn; only done settles it', () => {
  const log = start()
  assert.equal(log.apply(wire('input.transcript.updated', { turn: 1, text: 'I like', stable_text: 'I' }), source), true)
  assert.equal(log.snapshot()[0].stable, false)
  log.apply(wire('input.transcript.updated', { turn: 1, text: 'I like diagrams' }), source)
  log.apply(wire('input.transcript.done', { turn: 1, text: 'I like diagrams.' }), source)
  const rows = log.snapshot()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].text, 'I like diagrams.')
  assert.equal(rows[0].stable, true)
  assert.equal(rows[0].role, 'user')
})

test('revised uses previous as a compare-and-swap and ignores duplicate/stale final events', () => {
  const log = start()
  log.apply(wire('input.transcript.done', { turn: 0, text: 'I finished' }), source)
  const revised = wire('input.transcript.revised', { turn: 0, previous: 'I finished', text: 'I have not finished' })
  assert.equal(log.apply(revised, source), true)
  const version = log.snapshot()[0].version
  assert.equal(log.apply(revised, source), false)
  assert.equal(log.apply(wire('input.transcript.done', { turn: 0, text: 'I finished' }), source), false)
  assert.equal(log.apply(wire('input.transcript.updated', { turn: 0, text: 'I' }), source), false)
  assert.equal(log.apply(wire('input.transcript.revised', { turn: 0, previous: 'I finished', text: 'stale' }), source), false)
  assert.equal(log.snapshot()[0].text, 'I have not finished')
  assert.equal(log.snapshot()[0].version, version)
})

test('unassociated input, revisions before done and invalid text are not retained', () => {
  const log = start()
  for (const data of [{ text: 'no turn' }, { turn: null, text: 'no turn' }, { turn: 1, text: null }]) {
    assert.equal(log.apply(wire('input.transcript.done', data), source), false)
  }
  assert.equal(log.apply(wire('input.transcript.revised', { turn: 1, previous: 'a', text: 'b' }), source), false)
  assert.deepEqual(log.snapshot(), [])
})

test('generated output is a whole snapshot and never evidence of playback', () => {
  const log = start()
  log.apply(created, source)
  log.apply(output('output.transcript.updated', 'Hello'), source)
  log.apply(output('output.transcript.updated', 'Hello world'), source)
  log.apply(output('output.transcript.done', 'Hello world.'), source)
  log.apply(wire('response.ended', { run_id: 'r1', turn_id: 't1', status: 'completed' }), source)
  const row = log.snapshot()[0]
  assert.equal(row.generatedText, 'Hello world.')
  assert.equal(row.text, '')
  assert.equal(row.stable, false)
  assert.equal(row.role, 'assistant')
})

test('playback confirmation advances only a monotonic generated prefix', () => {
  const log = start()
  log.apply(created, source)
  log.apply(output('output.transcript.done', 'Hello world.'), source)
  assert.equal(log.confirmPlayback({ runId: 'r1', turnId: 't1', text: 'Hello' }, source), true)
  assert.equal(log.confirmPlayback({ runId: 'r1', turnId: 't1', text: 'He' }, source), false)
  assert.equal(log.confirmPlayback({ runId: 'r1', turnId: 't1', text: 'Other' }, source), false)
  assert.equal(log.confirmPlayback({ runId: 'r1', turnId: 'wrong', text: 'Hello world.' }, source), false)
  assert.equal(log.confirmPlayback({ runId: 'r1', turnId: 't1', text: 'Hello world.' }, source), true)
  assert.equal(log.snapshot()[0].text, 'Hello world.')
  assert.equal(log.snapshot()[0].stable, true)
})

test('interrupted locks the heard text against late done and playback reports', () => {
  const log = start()
  log.apply(created, source)
  log.apply(output('output.transcript.done', 'Hello world.'), source)
  log.confirmPlayback({ runId: 'r1', turnId: 't1', text: 'Hello' }, source)
  assert.equal(log.apply(output('response.interrupted', 'Hello'), source), true)
  assert.equal(log.apply(output('output.transcript.done', 'Hello world.'), source), false)
  assert.equal(log.confirmPlayback({ runId: 'r1', turnId: 't1', text: 'Hello world.' }, source), false)
  assert.equal(log.apply(output('response.interrupted', 'different'), source), false)
  assert.equal(log.snapshot()[0].text, 'Hello')
  assert.equal(log.snapshot()[0].interrupted, true)
  assert.equal(log.snapshot()[0].stable, true)
})

test('zero playback interruption keeps empty heard text and never exposes generated text', () => {
  const log = start()
  log.apply(created, source)
  log.apply(output('output.transcript.updated', 'Not heard'), source)
  log.apply(output('response.interrupted', ''), source)
  assert.equal(log.snapshot()[0].text, '')
  assert.equal(log.snapshot()[0].interrupted, true)
})

test('missing interruption text fails closed and locks only the locally confirmed prefix', () => {
  const log = start()
  log.apply(created, source)
  log.apply(output('output.transcript.done', 'Hello world.'), source)
  log.confirmPlayback({ runId: 'r1', turnId: 't1', text: 'Hello' }, source)
  assert.equal(log.apply(wire('response.interrupted', { run_id: 'r1' }), source), true)
  assert.equal(log.snapshot()[0].text, 'Hello')
  assert.equal(log.snapshot()[0].interrupted, true)
})

test('output requires a matching created response; interruption can use a known run alone', () => {
  const log = start()
  assert.equal(log.apply(output('output.transcript.done', 'unassociated'), source), false)
  log.apply(created, source)
  assert.equal(log.apply(output('output.transcript.done', 'wrong', { turn_id: 'wrong' }), source), false)
  assert.equal(log.apply(wire('response.interrupted', { text: 'unsafe' }), source), false)
  assert.equal(log.apply(wire('response.interrupted', { turn_id: 't1', text: 'unsafe' }), source), false)
  assert.equal(log.apply(wire('response.interrupted', { run_id: 'r1', text: 'heard' }), source), true)
  assert.equal(log.snapshot()[0].text, 'heard')
})

test('local bindings reject cross-bot, cross-session, old-epoch and self-reported identity', () => {
  const log = start()
  const event = wire('input.transcript.done', { turn: 1, text: 'private', ...source })
  for (const binding of [undefined, { ...source, botId: 'other' }, { ...source, sessionId: 'other' }, { ...source, epoch: 0 }]) {
    assert.equal(log.apply(event, binding), false)
  }
  assert.deepEqual(log.snapshot(), [])
})

test('reconnect preserves history but rejects old transport and old response callbacks', () => {
  const log = start()
  log.apply(wire('input.transcript.done', { turn: 1, text: 'keep' }), source)
  log.apply(created, source)
  log.apply(output('output.transcript.done', 'old response'), source)
  assert.equal(log.reconnect(2), true)
  const next = { ...source, epoch: 2 }
  assert.equal(log.apply(wire('input.transcript.done', { turn: 2, text: 'late' }), source), false)
  assert.equal(log.apply(output('output.transcript.done', 'late'), next), false)
  assert.equal(log.confirmPlayback({ runId: 'r1', turnId: 't1', text: 'old response' }, next), false)
  assert.equal(log.apply(created, next), false)
  assert.equal(log.apply(wire('input.transcript.done', { turn: 2, text: 'new' }), next), true)
  assert.equal(log.snapshot().filter(row => row.role === 'user').length, 2)
  assert.equal(log.reconnect(2), false)
  assert.equal(log.reconnect(1), false)
})

test('snapshots cannot mutate internal state or another Bot instance', () => {
  const log = start()
  log.apply(wire('input.transcript.done', { turn: 1, text: 'keep' }), source)
  const rows = log.snapshot()
  rows[0].text = 'changed'
  rows.push({ text: 'injected' })
  assert.equal(log.snapshot()[0].text, 'keep')
  assert.equal(log.snapshot().length, 1)
  assert.deepEqual(new MossLiveTranscripts({ ...source, botId: 'other' }).snapshot(), [])
})

test('malformed wire frames and unknown actions do nothing', () => {
  const log = start()
  for (const event of [null, {}, { action: 'input.transcript.done' }, wire('other', {}), wire('response.created', { run_id: 'r1', turn_id: 't1' })]) {
    assert.equal(log.apply(event, source), false)
  }
  assert.deepEqual(log.snapshot(), [])
})

test('invalid binding construction fails and invalid reconnect does not change it', () => {
  for (const binding of [undefined, {}, { ...source, botId: '' }, { ...source, epoch: -1 }, { ...source, epoch: NaN }]) {
    assert.throws(() => new MossLiveTranscripts(binding), TypeError)
  }
  const log = start()
  assert.equal(log.reconnect(NaN), false)
  assert.equal(log.reconnect('2'), false)
  assert.equal(log.apply(wire('input.transcript.done', { turn: 1, text: 'still current' }), source), true)
})

test('late updates do not rewind played text or mutate another response', () => {
  const log = start()
  log.apply(created, source)
  log.apply(output('output.transcript.updated', 'Hello world.'), source)
  log.confirmPlayback({ runId: 'r1', turnId: 't1', text: 'Hello' }, source)
  assert.equal(log.apply(output('output.transcript.updated', 'Hi'), source), false)
  log.apply(wire('response.created', { run_id: 'r2', turn_id: 't2', kind: 'backchannel' }), source)
  assert.equal(log.apply(created, source), false)
  log.apply(output('response.interrupted', 'Hello'), source)
  assert.equal(log.snapshot()[1].interrupted, false)
  assert.equal(log.snapshot()[1].text, '')
  assert.equal(log.snapshot()[0].text, 'Hello')
})

test('playback confirmation before generation done settles only after done arrives', () => {
  const log = start()
  log.apply(created, source)
  log.apply(output('output.transcript.updated', 'Hello'), source)
  const played = { runId: 'r1', turnId: 't1', text: 'Hello' }
  assert.equal(log.confirmPlayback(played, { ...source, botId: 'other' }), false)
  log.confirmPlayback(played, source)
  assert.equal(log.snapshot()[0].stable, false)
  log.apply(output('output.transcript.done', 'Hello'), source)
  assert.equal(log.snapshot()[0].stable, true)
  assert.equal(log.apply(output('output.transcript.done', 'Hello again'), source), false)
})

test('binding is copied and invalid turn identifiers never create stable rows', () => {
  const original = { ...source }
  const log = new MossLiveTranscripts(original)
  original.botId = 'other'
  for (const turn of [false, {}, [], '', ' ', -1, Infinity]) {
    assert.equal(log.apply(wire('input.transcript.done', { turn, text: 'unsafe' }), source), false)
  }
  assert.deepEqual(log.snapshot(), [])
  assert.equal(log.apply(wire('input.transcript.done', { turn: 1, text: 'safe' }), source), true)
})
