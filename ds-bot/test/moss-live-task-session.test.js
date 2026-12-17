import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createMossLiveTaskSession } from '../src/host/moss-live-task-session.js'

const tick = async () => { for (let i = 0; i < 30; i++) await Promise.resolve() }
const created = (id = 'delegation', objective = 'Check the mock data.') => ({ action: 'session.delegation.created', data: {
  delegation: { type: 'delegation', target: 'client', id }, objective, context: [], owner_turn_id: 'turn', purpose: 'task',
} })
const cancelled = id => ({ action: 'session.delegation.cancelled', data: { delegation_id: id } })
const setup = (t, overrides = {}) => {
  const runs = new Map(), listeners = new Map(), starts = [], cancellations = [], wires = [], locals = []
  let owner = true, connected = true
  const rt = { botOf: () => ({}), readOnly: () => undefined, mossLiveRuns: {
    async start(args) { starts.push(args); const run = { runId: 'run-' + starts.length, status: 'running' }; runs.set(run.runId, run); return { run } },
    get: ({ runId }) => runs.get(runId),
    subscribe({ runId, onEvent }) { listeners.set(runId, onEvent); return () => listeners.delete(runId) },
    async cancel(args) { cancellations.push(args); return { ok: true, run: { status: 'stopped' } } },
    ...overrides,
  } }
  const bridge = createMossLiveTaskSession(rt, { botId: 'bot', sessionId: 'moss', isOwner: () => owner })
  const attach = () => bridge.attach({ isCurrent: () => connected, send: value => { wires.push(value); return true }, local: value => locals.push(value) })
  attach(); t.after(() => bridge.dispose())
  return { bridge, rt, starts, cancellations, wires, locals, runs, listeners, attach,
    detach() { connected = false; bridge.detach() }, reconnect() { connected = true; attach() }, revoke() { owner = false },
    update(status, text) { const run = runs.get('run-1'); run.status = status; run.output = { text }; listeners.get(run.runId)?.({ event: status === 'waiting_human' ? 'human.required' : 'run.' + status }) },
  }
}

test('one actual-session delegation dispatches once; terminal completion uses acknowledged idempotent commentary', async t => {
  const h = setup(t)
  h.bridge.receive(created()); h.bridge.receive(created()); await tick()
  assert.equal(h.starts.length, 1)
  assert.match(h.starts[0].idempotencyKey, /mlm:bot:moss:delegation/)
  assert.equal(h.wires[0].action, 'session.thinking.append')
  assert.equal(h.wires[0].status, 'in_progress')
  assert.ok(h.wires[0].content)
  assert.equal(h.wires[0].data, undefined)
  h.update('completed', 'Verified result.'); await tick()
  assert.equal(h.locals.at(-1).kind, 'task-update')
  assert.equal(h.locals.at(-1).task.text, 'Verified result.')
  const done = h.wires.at(-1)
  assert.equal(done.action, 'session.commentary.append'); assert.equal(done.status, 'completed')
  assert.equal(done.content, 'Verified result.'); assert.ok(done.event_id)
  h.bridge.receive({ action: 'session.commentary.appended', data: { client_event_id: done.event_id } })
  h.detach(); h.reconnect(); await tick()
  assert.equal(h.wires.filter(value => value.event_id === done.event_id).length, 1)
})

test('disconnect never cancels work, owned reconnect preserves its subscription and resends unacknowledged payload unchanged', async t => {
  const h = setup(t)
  h.bridge.receive(created()); await tick(); const progress = structuredClone(h.wires[0])
  h.detach(); h.update('completed', 'Finished while disconnected.'); await tick()
  assert.equal(h.cancellations.length, 0); assert.equal(h.listeners.size, 1)
  h.reconnect(); h.bridge.receive(created()); await tick()
  assert.equal(h.starts.length, 1)
  assert.deepEqual(h.wires.findLast(value => value.event_id === progress.event_id), progress)
  assert.equal(h.wires.at(-1).content, 'Finished while disconnected.')
  h.bridge.dispose(); assert.equal(h.listeners.size, 0)
})

test('cancel before a delayed Run bind is consumed as an ownership intent, never emitted as wire JSON', async t => {
  const pending = Promise.withResolvers()
  const h = setup(t, { start: () => pending.promise })
  h.bridge.receive(created()); h.bridge.receive(cancelled('delegation')); await tick()
  pending.resolve({ run: { runId: 'owned', status: 'running' } }); await tick()
  assert.deepEqual(h.cancellations, [{ botId: 'bot', runId: 'owned' }])
  assert.equal(h.wires.some(value => value.type === 'cancel-intent'), false)
})

test('cancellation tombstones survive reconnect and suppress late created events and stale results', async t => {
  const h = setup(t)
  h.bridge.receive(cancelled('late')); h.detach(); h.reconnect(); h.bridge.receive(created('late')); await tick()
  assert.equal(h.starts.length, 0)
  h.bridge.receive(created()); await tick(); h.bridge.receive(cancelled('delegation')); await tick()
  const count = h.wires.length; h.update('completed', 'Must not return cancelled output.'); await tick()
  assert.equal(h.wires.length, count)
})

test('busy dispatch failure and unsafe cancellation have fixed truthful reports and never leak raw errors', async t => {
  const busy = setup(t, { start: async () => { throw new Error('PRIVATE_UPSTREAM_BODY') } })
  busy.bridge.receive(created()); await tick()
  assert.equal(busy.wires.at(-1).status, 'failed')
  assert.doesNotMatch(JSON.stringify(busy.wires), /PRIVATE_UPSTREAM_BODY/)
  const h = setup(t, { cancel: async () => ({ ok: false, code: 'moss-live/unsafe-stop' }) })
  h.bridge.receive(created()); await tick(); h.bridge.receive(cancelled('delegation')); await tick()
  const notice = h.wires.at(-1)
  assert.equal(notice.delegation_id, null)
  assert.match(notice.content, /cannot confirm|could not safely/i)
  assert.doesNotMatch(notice.content, /has been stopped|was stopped/i)
})

test('waiting approval is in-progress commentary and owner revocation prevents all later callbacks', async t => {
  const h = setup(t)
  h.bridge.receive(created()); await tick(); h.update('waiting_human'); await tick()
  assert.equal(h.wires.at(-1).action, 'session.commentary.append')
  assert.equal(h.wires.at(-1).status, 'in_progress')
  assert.match(h.wires.at(-1).content, /existing approval|question/)
  assert.equal(h.rt.mossLiveRuns.respond, undefined)
  h.revoke(); const count = h.wires.length; h.update('completed', 'private'); await tick()
  assert.equal(h.wires.length, count)
  assert.equal(h.bridge.receive(created('other')), false)
})

test('an already-ended or unverified cancellation response never claims that work was stopped', async t => {
  for (const run of [{ status: 'completed' }, { status: 'failed' }, undefined]) {
    const h = setup(t, { cancel: async () => ({ ok: true, run }) })
    h.bridge.receive(created()); await tick(); h.bridge.receive(cancelled('delegation')); await tick()
    assert.doesNotMatch(h.wires.at(-1).content, /confirmed.*stopped|has stopped/)
  }
})

test('an acknowledgement for a different delegation cannot discard an unconfirmed report', async t => {
  const h = setup(t)
  h.bridge.receive(created()); await tick()
  const progress = h.wires[0]
  h.bridge.receive({ action: 'session.thinking.appended', data: { client_event_id: progress.event_id, delegation_id: 'other' } })
  h.detach(); h.reconnect(); await tick()
  assert.equal(h.wires.filter(value => value.event_id === progress.event_id).length, 2)
})
