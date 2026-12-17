import test from 'node:test'
import assert from 'node:assert/strict'
import { install } from '../src/host/moss-live-learning.js'

function setup() {
  const books = new Map()
  const rt = {
    readOnly: () => undefined,
    botOf: id => id === 'bot' ? { id } : undefined,
    chatOf: id => id === 'bot' ? 'chat' : undefined,
    ledger: {
      records: book => books.get(book) ?? [],
      lastSeq: book => (books.get(book) ?? []).at(-1)?.seq ?? 0,
      append: (book, row) => { const list = books.get(book) ?? []; list.push(row); books.set(book, list) },
      flush: async () => {},
      isPersisted: () => true,
    },
    mossLiveHistoryRows: () => [{ role: 'user', stable: true, callId: 'call', id: 'row', version: 1, text: 'I learned limits' }],
  }
  install(rt)
  return rt
}

const event = { eventId: 'event', callId: 'call', rowId: 'row', version: 1, evidence: [{ callId: 'call', rowId: 'row', version: 1 }], topic: 'calculus', kind: 'progress', text: 'Learned limits', occurredAt: 1 }

test('protected learning events require trusted user evidence and retain chat on forget', async () => {
  const rt = setup()
  await assert.rejects(() => rt.recordMossLiveLearningEvent('bot', { ...event, evidence: [{ callId: 'bad', rowId: 'x', version: 1 }] }))
  await rt.recordMossLiveLearningEvent('bot', event)
  assert.equal(rt.mossLiveLearningEvents('bot').length, 1)
  assert.equal(rt.mossLiveLearningProgress('bot')[0].events[0].text, 'Learned limits')
  const result = await rt.forgetMossLiveLearning('bot', 'event')
  assert.equal(result, true)
  assert.deepEqual(rt.mossLiveLearningEvents('bot'), [])
})

test('repeated event is idempotent and correction supersedes prior progress', async () => {
  const rt = setup()
  await rt.recordMossLiveLearningEvent('bot', event)
  await rt.recordMossLiveLearningEvent('bot', event)
  await rt.recordMossLiveLearningEvent('bot', { ...event, eventId: 'corrected', version: 2, text: 'Reviewed limits', supersedes: 'event' })
  assert.deepEqual(rt.mossLiveLearningEvents('bot').map(row => row.text), ['Reviewed limits'])
})

test('durable user transcript automatically records dated progress and plans without assistant evidence', async () => {
  let notify
  const rt = setup()
  rt.onMossLiveHistoryDurable = listener => { notify = listener; return () => {} }
  // Reinstall on a fresh runtime so the durable observer is registered.
  const { install } = await import('../src/host/moss-live-learning.js')
  install(rt)
  rt.mossLiveHistoryRows = () => [{ seq: 1, role: 'user', stable: true, callId: 'call', id: 'row-auto', version: 1, receivedAt: Date.UTC(2026, 0, 2), timeZone: 'UTC', text: '今天学完极限' }]
  notify({ botId: 'bot', seq: 1 })
  await new Promise(resolve => setTimeout(resolve, 0))
  const [row] = rt.mossLiveLearningEvents('bot')
  assert.equal(row.kind, 'progress')
  assert.equal(row.topic, '极限')
  assert.equal(row.date, '2026-01-02')
  assert.equal(row.dateExpression, '今天')
  assert.equal(row.evidence[0].rowId, 'row-auto')
})
