import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createMossLiveSocketFactory, MOSS_LIVE_PATH } from '../src/client/moss-live-socket.js'

class Socket extends EventTarget {
  readyState = 1
  bufferedAmount = 0
  sent = []
  send(value) { this.sent.push(JSON.parse(value)) }
  close() { this.readyState = 3; this.dispatchEvent(new Event('close')) }
  emit(value) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(value) })) }
}
const config = { botId: 'a', voiceId: 'v', persona: {}, instructions: '', replyLanguage: 'zh' }
const setup = (options = {}) => {
  const raw = new Socket()
  let path
  const factory = createMossLiveSocketFactory({ config, openRawSocket: route => { path = route; return raw }, createTransport: socket => socket, getTimeZone: () => undefined, ...options })
  return { raw, factory, path: () => path }
}

test('host binding is mandatory before exposing the transport to the runtime', async () => {
  const h = setup()
  const opened = h.factory({ botId: 'a' })
  assert.equal(h.path(), MOSS_LIVE_PATH)
  assert.deepEqual(h.raw.sent, [{ kind: 'bind', botId: 'a', sessionId: null }])
  h.raw.emit({ kind: 'bound', config })
  assert.equal(await opened, h.raw)
  h.raw.close()
})

test('binding shares only the available device time zone, never location or capture authority', async () => {
  const h = setup({ getTimeZone: () => 'America/Tijuana' })
  const opened = h.factory({ botId: 'a' })
  assert.deepEqual(h.raw.sent, [{ kind: 'bind', botId: 'a', sessionId: null, timeZone: 'America/Tijuana' }])
  h.raw.emit({ kind: 'bound', config }); await opened; h.raw.close()
})

test('a mismatched Bot or host configuration is refused without revealing payloads', async () => {
  const h = setup()
  await assert.rejects(h.factory({ botId: 'b' }), /unavailable/)
  const second = setup()
  const opened = second.factory({ botId: 'a', sessionId: 'own-session' })
  second.raw.emit({ kind: 'bound', config: { ...config, voiceId: 'other' } })
  await assert.rejects(opened, /unavailable/)
  assert.equal(second.raw.readyState, 3)
})

test('cancelling a connection while binding closes immediately and rejects late receipts', async () => {
  const h = setup()
  const controller = new AbortController()
  const opened = h.factory({ botId: 'a', signal: controller.signal })
  controller.abort()
  await assert.rejects(opened, /unavailable/)
  h.raw.emit({ kind: 'bound', config })
  assert.equal(h.raw.readyState, 3)
})

test('pre-aborted requests do not construct a socket', async () => {
  const h = setup()
  await assert.rejects(h.factory({ botId: 'a', signal: AbortSignal.abort() }), /unavailable/)
  assert.equal(h.path(), undefined)
})

test('a carrier without observable physical backlog cannot open a product call', async () => {
  const h = setup()
  delete h.raw.bufferedAmount
  await assert.rejects(h.factory({ botId: 'a' }), /unavailable/)
  assert.equal(h.raw.readyState, 3)
})
