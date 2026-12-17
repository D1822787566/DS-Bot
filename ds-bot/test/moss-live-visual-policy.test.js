import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createMossLiveVisualPolicy, visualInstructions } from '../src/host/moss-live-visual-policy.js'

test('visual policy preserves persona within the protocol budget and is replaced, never appended repeatedly', () => {
  const off = visualInstructions('Bot persona', false)
  assert.match(off, /^Bot persona/)
  assert.match(off, /Do not proactively/)
  const on = visualInstructions(off, true)
  assert.match(on, /only while screen sharing/)
  assert.equal(on.split('Realtime visual reminder policy:').length, 2)
  assert.equal(visualInstructions(on, false), off)
  assert.ok([...visualInstructions('文'.repeat(16000), true)].length <= 16000)
})

function fixture(t) {
  const sent = [], local = [], timers = new Set()
  let live = true, failed = false
  const policy = createMossLiveVisualPolicy({ instructions: visualInstructions('Bot persona', false), valid: () => live,
    send: event => { sent.push(event); return true }, local: event => local.push(event), onFailure: () => { failed = true },
    setTimer: fn => { timers.add(fn); return fn }, clearTimer: fn => timers.delete(fn) })
  t.after(() => policy.close())
  return { policy, sent, local, timers, revoke: () => { live = false }, get failed() { return failed } }
}

test('reminders are off until an explicit setting is acknowledged, without enabling capture', t => {
  const f = fixture(t)
  assert.equal(f.policy.enabled, false)
  assert.equal(f.policy.client({ action: 'screen.reminders', enabled: true }), true)
  assert.equal(f.policy.enabled, false)
  assert.equal(f.sent[0].action, 'session.update')
  assert.equal(f.sent[0].session.wake_policy.type, 'speech_and_vision')
  assert.equal(f.sent.some(event => event.action === 'video.state'), false)
  assert.equal(f.policy.server({ action: 'session.updated', data: { error: '' } }), true)
  assert.deepEqual(f.local, [{ kind: 'screen-reminders', enabled: true }])
  assert.equal(f.timers.size, 0)
  assert.equal(f.policy.enabled, true)
})

test('disabling reminders retains capture authority separately and acknowledgement errors keep the actual state', t => {
  const f = fixture(t)
  f.policy.client({ action: 'screen.reminders', enabled: true }); f.policy.server({ action: 'session.updated', data: { error: '' } })
  f.policy.client({ action: 'screen.reminders', enabled: false })
  assert.equal(f.sent.at(-1).session.wake_policy.type, 'speech')
  f.policy.server({ action: 'session.updated', data: { error: 'PRIVATE_UPSTREAM' } })
  assert.equal(f.policy.enabled, true)
  assert.deepEqual(f.local.at(-1), { kind: 'screen-reminders', enabled: true, error: 'visual_reminders_unavailable' })
  assert.doesNotMatch(JSON.stringify(f.local), /PRIVATE_UPSTREAM/)
})

test('parallel, expanded, revoked and late controls never alter another configuration', t => {
  const f = fixture(t)
  assert.equal(f.policy.client({ action: 'screen.reminders', enabled: true, instructions: 'forged' }), false)
  f.policy.client({ action: 'screen.reminders', enabled: true })
  assert.equal(f.policy.client({ action: 'screen.reminders', enabled: false }), false)
  f.policy.close()
  assert.equal(f.policy.server({ action: 'session.updated', data: { error: '' } }), false)
  assert.deepEqual(f.local, [])
})

test('a lost policy acknowledgement fails closed instead of claiming the control was applied', t => {
  const f = fixture(t)
  f.policy.client({ action: 'screen.reminders', enabled: true })
  ;[...f.timers][0]()
  assert.equal(f.failed, true)
  assert.equal(f.policy.enabled, false)
  assert.equal(f.local.at(-1).error, 'visual_reminders_unavailable')
})
