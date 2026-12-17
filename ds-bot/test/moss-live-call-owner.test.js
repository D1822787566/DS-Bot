import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createMossLiveCallOwner } from '../src/client/moss-live-call-owner.js'

const controller = () => { const calls = []; return { calls, snapshot: () => ({ state: 'disconnected' }), disconnect: () => { calls.push('disconnect') } } }

test('owner is inert, one controller per Bot, and surface detach does not hang up', async () => {
  const made = [], owner = createMossLiveCallOwner({ createController: async () => { const value = controller(); made.push(value); return value } })
  assert.equal(made.length, 0)
  await owner.selectBot('bot', { voiceId: 'v' })
  const surface = owner.attachSurface(); const first = await owner.controller({ voiceId: 'v' })
  surface.detach(); assert.equal(first.calls.length, 0)
  const second = await owner.controller({ voiceId: 'v' }); assert.equal(second, first)
  await owner.selectBot('other', { voiceId: 'v2' }); assert.deepEqual(first.calls, ['disconnect'])
  assert.equal(made.length, 1)
  await owner.dispose()
})

test('late controller after owner disposal is disconnected and cannot become active', async () => {
  const pending = Promise.withResolvers(), owner = createMossLiveCallOwner({ createController: () => pending.promise })
  await owner.selectBot('bot', {})
  const creating = owner.controller({})
  await owner.dispose()
  const value = controller(); pending.resolve(value)
  await assert.rejects(creating, /disposed/)
  assert.deepEqual(value.calls, ['disconnect'])
})
