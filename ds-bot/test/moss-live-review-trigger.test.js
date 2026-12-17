import assert from 'node:assert/strict'
import { test } from 'node:test'
import { install } from '../src/host/moss-live-review-trigger.js'

function fixture(t) {
  let listener, dispose, next = 0
  const timers = new Map(), calls = [], rows = []
  const rt = {
    ctx: { effect(fn) { dispose = fn() } },
    onMossLiveHistoryDurable(fn) { listener = fn; return () => { listener = undefined } },
    mossLiveHistoryPage(_bot, { afterSeq, limit }) { const fresh = rows.filter(row => row.seq > afterSeq); return { rows: fresh.slice(0, limit), more: fresh.length > limit } },
    scheduleMossLiveReview: async (bot, options) => { calls.push([bot, options.reason]) },
    warn() {},
  }
  install(rt, { pauseMs: 100, minRows: 3, minChars: 1000,
    setTimer(fn) { const id = ++next; timers.set(id, fn); return id }, clearTimer(id) { timers.delete(id) } })
  t.after(() => dispose?.())
  const tick = async () => { for (let i = 0; i < 10; i++) await Promise.resolve() }
  return { rt, rows, calls, timers, dispose: () => dispose(), get listener() { return listener },
    async add(seq, text = 'words', stable = true) { rows.push({ seq, text, stable }); listener({ botId: 'bot', seq, callId: 'call' }); await tick() },
    async pause() { for (const [id, fn] of [...timers]) { timers.delete(id); fn() } await tick() }, tick,
  }
}

test('durable source thresholds and pause use the existing review queue, never model text payloads', async t => {
  const f = fixture(t)
  await f.add(1); await f.add(2)
  assert.deepEqual(f.calls, [])
  await f.add(3)
  assert.deepEqual(f.calls, [['bot', 'stable']])
  await f.add(4)
  await f.pause()
  assert.deepEqual(f.calls, [['bot', 'stable'], ['bot', 'pause']])
})

test('activity postpones pending pause, end flushes even without a new durable notification', async t => {
  const f = fixture(t)
  await f.add(1)
  const before = [...f.timers.keys()]
  f.rt.noteMossLiveActivity('bot')
  assert.equal(f.timers.has(before[0]), false)
  await f.rt.finishMossLiveReview('bot')
  assert.deepEqual(f.calls, [['bot', 'end']])
  assert.equal(f.timers.size, 0)
})

test('unstable fragments do not meet content threshold and cannot inject review evidence', async t => {
  const f = fixture(t)
  await f.add(1, 'x'.repeat(1200), false)
  assert.deepEqual(f.calls, [])
  await f.add(2, 'x'.repeat(1000))
  assert.deepEqual(f.calls, [['bot', 'stable']])
})

test('disposing removes callbacks and every owned timer', async t => {
  const f = fixture(t)
  await f.add(1)
  assert.equal(f.timers.size, 1)
  f.dispose()
  assert.equal(f.timers.size, 0)
  assert.equal(f.listener, undefined)
  await f.rt.finishMossLiveReview('bot')
  assert.deepEqual(f.calls, [])
})
