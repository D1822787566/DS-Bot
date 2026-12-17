import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createMossLiveTools, MOSS_LIVE_TOOLS } from '../src/host/moss-live-tools.js'

const event = (id, name = 'dsbot_read_memory', args = '{}') => ({ action: 'response.function_call_arguments.done', data: { call_id: id, name, arguments: args } })
const tick = async () => { for (let i = 0; i < 20; i++) await Promise.resolve() }
function fixture(t, overrides = {}) {
  const sent = [], calls = []
  const rt = {
    mossLiveReadMemory: async (...args) => { calls.push(args); return { entries: [{ text: 'Preference', expired: false }] } },
    mossLiveChatQuery: () => ({ lines: ['[voice call] User: prior words'] }),
    ...overrides,
  }
  let active = true
  const handle = createMossLiveTools({ rt, botId: 'bot', valid: () => active, send: value => { sent.push(value); return true } })
  t.after(() => handle.close())
  return { handle, sent, calls, invalidate: () => { active = false } }
}

test('tools expose only scoped read operations, never arbitrary execution or memory-panel writes', () => {
  assert.deepEqual(MOSS_LIVE_TOOLS.map(tool => tool.name), ['dsbot_read_memory', 'dsbot_read_chat'])
  assert.ok(MOSS_LIVE_TOOLS.every(tool => tool.read_only === true && tool.execution_mode === 'sync'))
  assert.ok(MOSS_LIVE_TOOLS.every(tool => !JSON.stringify(tool.parameters).includes('botId')))
})

test('one call executes once; result acknowledgement precedes a correlated continuation', async t => {
  const f = fixture(t)
  f.handle.receive(event('one')); f.handle.receive(event('one'))
  await tick()
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0][0], 'bot')
  assert.equal(f.sent.length, 1)
  assert.equal(f.sent[0].item.call_id, 'one')
  f.handle.receive({ action: 'conversation.item.created', data: { item: { type: 'function_call_output', call_id: 'one', id: 'item' } } })
  assert.deepEqual(f.sent.at(-1), { action: 'response.create', event_id: 'tool-one', response: { call_ids: ['one'] } })
  f.handle.receive({ action: 'conversation.item.created', data: { item: { type: 'function_call_output', call_id: 'one' } } })
  assert.equal(f.sent.length, 2)
})

test('response.done duplicates cannot execute again and altered calls fail closed', async t => {
  const f = fixture(t)
  f.handle.receive(event('one'))
  f.handle.receive({ action: 'response.done', data: { response: { output: [{ type: 'function_call', call_id: 'one', name: 'dsbot_read_memory', arguments: '{}' }] } } })
  await tick(); assert.equal(f.calls.length, 1)
  assert.equal(f.handle.receive(event('one', 'dsbot_read_chat')), false)
})

test('bad or expanded arguments produce fixed errors without touching a service', async t => {
  for (const args of ['{', '{"botId":"other"}', '{"query":42}', '{"query":"' + 'x'.repeat(161) + '"}']) {
    const f = fixture(t); f.handle.receive(event('one', 'dsbot_read_memory', args)); await tick()
    assert.equal(f.calls.length, 0)
    assert.match(f.sent[0].item.output, /invalid_arguments/)
  }
})

test('late results after identity revocation or close never reach another session', async t => {
  const pending = Promise.withResolvers()
  const f = fixture(t, { mossLiveReadMemory: () => pending.promise })
  f.handle.receive(event('one')); await tick(); f.invalidate(); pending.resolve({ entries: ['private'] }); await tick()
  assert.deepEqual(f.sent, [])
})

test('private failures and oversized results do not leak secrets or overflow the carrier', async t => {
  const f = fixture(t, { mossLiveReadMemory: async () => { throw new Error('PRIVATE_KEY') } })
  f.handle.receive(event('one')); await tick()
  assert.doesNotMatch(f.sent[0].item.output, /PRIVATE_KEY/)
  assert.match(f.sent[0].item.output, /unavailable/)
  const big = fixture(t, { mossLiveReadMemory: async () => ({ text: 'x'.repeat(100_000) }) })
  big.handle.receive(event('one')); await tick()
  assert.ok(big.sent[0].item.output.length < 20_000)
})

test('owned reconnect retains call tombstones and never resends an uncertain continuation', async t => {
  const state = new Map(), sent = []
  let count = 0
  const options = { state, rt: { mossLiveReadMemory: async () => { count++; return [] } }, botId: 'bot', valid: () => true, send: event => { sent.push(event); return true } }
  const first = createMossLiveTools(options)
  first.receive(event('one')); await tick()
  first.receive({ action: 'conversation.item.created', data: { item: { type: 'function_call_output', call_id: 'one' } } })
  first.close()
  const next = createMossLiveTools(options); t.after(() => next.close())
  next.receive(event('one')); await tick()
  next.receive({ action: 'conversation.item.created', data: { item: { type: 'function_call_output', call_id: 'one' } } })
  assert.equal(count, 1)
  assert.equal(sent.length, 2)
})
