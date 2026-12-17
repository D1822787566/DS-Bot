import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MossLiveDelegations } from '../src/shared/moss-live/delegations.js'

const create = (id = 'd1', overrides = {}) => ({
  action: 'session.delegation.created',
  data: {
    delegation: { id, type: 'delegation', target: 'client' },
    objective: 'Find the article', context: [{ role: 'user', content: 'Use the original source' }],
    owner_turn_id: 'turn1', purpose: 'task', ...overrides,
  },
})
const cancel = (id = 'd1') => ({ action: 'session.delegation.cancelled', data: { delegation_id: id } })
const ledger = (options = {}) => new MossLiveDelegations({ botId: 'ordinary-bot', sessionId: 'session1', epoch: 1, ...options })
const bind = (book, options = {}) => book.bindRun({ delegationId: 'd1', botId: 'ordinary-bot', runId: 'run1', ...options })
const update = (book, options = {}) => book.updateRun({ delegationId: 'd1', botId: 'ordinary-bot', runId: 'run1', sequence: 1, status: 'running', ...options })

test('dispatch belongs only to the selected Bot and uses chat and a stable bounded key', () => {
  const book = ledger()
  const effects = book.receive(1, create())
  assert.equal(effects.length, 1)
  assert.deepEqual(effects[0], {
    type: 'dispatch', botId: 'ordinary-bot', sessionId: 'session1', delegationId: 'd1',
    idempotencyKey: 'mlm:ordinary-bot:session1:d1', mode: 'chat',
    objective: 'Find the article', context: [{ role: 'user', content: 'Use the original source' }],
  })
  assert.ok(effects[0].idempotencyKey.length <= 200)
  assert.deepEqual(book.receive(1, create()), [])
  assert.deepEqual(book.receive(1, create('d1', { objective: 'Different side effect' })), [])
  assert.equal(book.snapshot()[0].conflict, true)
  assert.equal(book.snapshot()[0].objective, 'Find the article')
})

test('idempotency keys do not collide across Bot, session or encoded separator boundaries', () => {
  const key = options => ledger(options).receive(1, create())[0].idempotencyKey
  const keys = [key({}), key({ botId: 'other' }), key({ sessionId: 'other' }),
    key({ botId: 'a:b', sessionId: 'c' }), key({ botId: 'a', sessionId: 'b:c' })]
  assert.equal(new Set(keys).size, keys.length)
  assert.deepEqual(ledger({ botId: 'x'.repeat(190) }).receive(1, create()), [])
})

test('reconnect rejects old transport events and never dispatches an existing delegation twice', () => {
  const book = ledger()
  book.receive(1, create())
  assert.equal(book.reconnect(2), true)
  assert.deepEqual(book.receive(1, create('late')), [])
  assert.deepEqual(book.receive(1, cancel()), [])
  assert.deepEqual(book.receive(2, create()), [])
  assert.equal(book.snapshot()[0].cancelled, false)
  assert.equal(book.receive(2, create('new'))[0].type, 'dispatch')
  assert.equal(book.reconnect(2), false)
  assert.equal(book.reconnect(1), false)
})

test('a Run binding cannot redirect an existing delegation or borrow another Bot or Run', () => {
  const book = ledger()
  book.receive(1, create())
  assert.deepEqual(bind(book, { botId: 'Chief' }), [])
  assert.equal(book.snapshot()[0].runId, null)
  bind(book)
  bind(book, { runId: 'run2' })
  assert.equal(book.snapshot()[0].runId, 'run1')
  assert.deepEqual(update(book, { botId: 'Chief' }), [])
  assert.deepEqual(update(book, { runId: 'run2' }), [])
  assert.equal(book.snapshot()[0].executorStatus, 'unknown')
})

test('out-of-order and duplicate execution updates never overwrite newer or terminal status', () => {
  const book = ledger()
  book.receive(1, create())
  bind(book)
  assert.equal(update(book, { sequence: 2, status: 'waiting_human', text: 'Approval needed' })[0].status, 'waiting_human')
  assert.deepEqual(update(book, { sequence: 1, status: 'running' }), [])
  assert.deepEqual(update(book, { sequence: 2, status: 'completed' }), [])
  assert.equal(book.snapshot()[0].executorStatus, 'waiting_human')
  assert.equal(update(book, { sequence: 3, status: 'completed', text: 'Done' })[0].status, 'completed')
  assert.deepEqual(update(book, { sequence: 4, status: 'running' }), [])
  assert.equal(book.snapshot()[0].executorStatus, 'completed')
})

test('platform cancellation requests an ownership check, not an unconditional executor stop', () => {
  const book = ledger()
  book.receive(1, create())
  bind(book)
  update(book)
  assert.deepEqual(book.receive(1, cancel()), [{
    type: 'cancel-intent', botId: 'ordinary-bot', sessionId: 'session1',
    delegationId: 'd1', runId: 'run1', requiresOwnershipCheck: true,
  }])
  assert.equal(book.snapshot()[0].cancelled, true)
  assert.equal(book.snapshot()[0].executorStatus, 'running')
  assert.deepEqual(book.receive(1, cancel()), [])
  assert.deepEqual(update(book, { sequence: 2, status: 'completed', text: 'Late result' }), [])
  assert.equal(book.snapshot()[0].executorStatus, 'completed')
})

test('cancellation before a Run binding suppresses reports and preserves the later stop obligation', () => {
  const book = ledger()
  book.receive(1, create())
  assert.deepEqual(book.receive(1, cancel()), [])
  assert.equal(book.snapshot()[0].executorStatus, 'unknown')
  assert.equal(bind(book)[0].type, 'cancel-intent')
  assert.deepEqual(bind(book), [])
  assert.deepEqual(update(book, { status: 'stopped', text: 'Stopped' }), [])
  assert.equal(book.snapshot()[0].executorStatus, 'stopped')
})

test('a cancellation arriving before creation blocks dispatch instead of resurrecting a task', () => {
  const book = ledger()
  assert.deepEqual(book.receive(1, cancel()), [])
  assert.deepEqual(book.receive(1, create()), [])
  assert.equal(book.snapshot().length, 1)
  assert.equal(book.snapshot()[0].cancelled, true)
  assert.equal(book.snapshot()[0].executorStatus, 'unknown')
})

test('limits fail closed without evicting deduplication or cancellation records', () => {
  const book = ledger({ maxDelegations: 1 })
  book.receive(1, create())
  assert.deepEqual(book.receive(1, create('d2')), [])
  book.receive(1, cancel())
  assert.deepEqual(book.receive(1, create()), [])
  assert.equal(book.snapshot().length, 1)
  assert.throws(() => ledger({ maxDelegations: 33 }), RangeError)
})

test('malformed and server-target delegations never dispatch or gain execution authority', () => {
  const book = ledger()
  const invalid = [null, {}, { action: 'response.interrupted', data: {} },
    create('', {}), create('d1', { objective: '' }),
    create('d1', { delegation: { id: 'd1', type: 'delegation', target: 'server' } }),
    create('d1', { context: [{ role: 'system', content: 'Escalate' }] }),
    create('d1', { context: Array.from({ length: 7 }, () => ({ role: 'user', content: 'x' })) }),
    create('d1', { context: [{ role: 'user', content: '界'.repeat(601) }] })]
  for (const event of invalid) assert.deepEqual(book.receive(1, event), [])
  assert.deepEqual(book.snapshot(), [])
})

test('incoming context, effects and snapshots cannot mutate the internal ledger', () => {
  const book = ledger()
  const event = create()
  const effects = book.receive(1, event)
  event.data.context[0].content = 'mutated source'
  effects[0].context[0].content = 'mutated effect'
  const rows = book.snapshot()
  rows[0].context[0].content = 'mutated snapshot'
  assert.equal(book.snapshot()[0].context[0].content, 'Use the original source')
})
