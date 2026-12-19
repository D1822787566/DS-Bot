import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { install, mossLiveRoutes, mossLiveRequestMeta } from '../src/host/moss-live-settings.js'
import { createMossLiveWorkletRoute } from '../src/host/moss-live-assets.js'

const setup = () => {
  const owner = { id: 'browser', principal: { kind: 'owner' }, signal: new AbortController().signal }
  const bot = { id: 'a', name: 'Teacher', role: 'Tutor', instructions: 'Be concise.' }
  let admitted = owner
  const connection = { browserPeer: owner, admit: () => ({ peer: admitted }) }
  const rt = { ctx: { get: name => name === 'connection' ? connection : undefined }, botOf: id => id === 'a' ? bot : undefined,
    load: async () => {}, mossLiveStatus: async () => ({ available: true, configured: true }),
  }
  install(rt)
  return { rt, owner, bot, admit: peer => { admitted = peer }, status: mossLiveRoutes(rt)['speech-live-status'].handler }
}

test('live configuration uses the selected Bot, never caller-supplied identity', async () => {
  const h = setup()
  const meta = mossLiveRequestMeta(h.rt.ctx, new Request('http://127.0.0.1/api/bot'))
  const status = await h.status({ body: { botId: 'a', persona: { name: 'spoof' } }, meta })
  assert.equal(status.config.botId, 'a')
  assert.equal(status.config.persona.name, 'Teacher')
  assert.ok(status.config.instructions.startsWith('Be concise.'))
  assert.equal(status.config.voiceId, '6c3152b1-1d4f-4e49-ade3-09f447712fec')
  await assert.rejects(h.status({ body: { botId: 'other' }, meta }), /Choose a Bot/)
})

test('missing admission, owner API peers, cancelled peers and remote routes never gain live metadata', async () => {
  const h = setup()
  const request = new Request('http://127.0.0.1/api/bot')
  for (const peer of [undefined, { ...h.owner, id: 'api' }, { ...h.owner, principal: { kind: 'bot' } }, { ...h.owner, signal: AbortSignal.abort() }]) {
    h.admit(peer)
    const meta = mossLiveRequestMeta(h.rt.ctx, request)
    assert.equal(meta, undefined)
    await assert.rejects(h.status({ body: { botId: 'a', mossLivePeer: h.owner }, meta }), /authenticated window/)
  }
  await assert.rejects(h.status({ body: { botId: 'a' }, remote: true, meta: { mossLivePeer: h.owner } }), /authenticated window/)
})

test('voice history is a scoped authenticated reader and cannot expand to another Bot or accept caller rows', async () => {
  const h = setup(), calls = []
  h.rt.mossLiveHistoryPage = (...args) => { calls.push(args); return { rows: [{ text: 'host journal' }], more: false } }
  h.rt.mossLiveHistoryVersion = () => 'durable-version'
  const route = mossLiveRoutes(h.rt)['speech-live-history'].handler
  const meta = { mossLivePeer: h.owner }
  const result = await route({ meta, body: { botId: 'a', afterSeq: 9, limit: 10, rows: [{ text: 'forged' }] } })
  assert.deepEqual(calls, [['a', { afterSeq: 9, limit: 10 }]])
  assert.deepEqual(result, { rows: [{ text: 'host journal' }], more: false, version: 'durable-version' })
  await assert.rejects(route({ body: { botId: 'a', mossLivePeer: h.owner } }), /authenticated window/)
  await assert.rejects(route({ meta, remote: true, body: { botId: 'a' } }), /authenticated window/)
  await assert.rejects(route({ meta, body: { botId: 'other' } }), /Choose a Bot/)
  assert.equal(calls.length, 1)
})


test('capture script uses the fixed generated asset and same-origin JS MIME without arbitrary path reads', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-worklet-asset-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'worklet.js')
  writeFileSync(file, '// mock processor')
  const route = createMossLiveWorkletRoute(file)
  const response = await route.fetch(new Request('http://127.0.0.1/api/bot/moss-live-capture-worklet.js?path=other'))
  assert.match(response.headers.get('content-type'), /^application\/javascript/)
  assert.equal(await response.text(), readFileSync(file, 'utf8'))
  assert.equal((await route.fetch(new Request('http://127.0.0.1/', { headers: { 'if-none-match': response.headers.get('etag') } }))).status, 304)
})

test('voice style supplements the live persona without replacing text instructions', () => {
  const h = setup()
  h.bot.mossLive = { voiceId: '6cc93520-3207-4f7a-bca9-2d560b9c306b', style: 'Use short spoken sentences.', theme: 'violet' }
  const config = h.rt.mossLiveConfig('a')
  assert.equal(config.voiceId, h.bot.mossLive.voiceId)
  assert.match(config.instructions, /^Be concise\./)
  assert.match(config.instructions, /Use short spoken sentences\./)
  assert.equal(h.bot.instructions, 'Be concise.')
  assert.equal(config.persona.name, 'Teacher')
  delete h.bot.mossLive.style
  assert.doesNotMatch(h.rt.mossLiveConfig('a').instructions, /Use short spoken sentences\./)
})

test('automatic voice assignment is explicit, saved once and never overwrites a saved manual voice', async () => {
  const h = setup()
  const other = { id: 'b', role: 'Tutor' }
  h.rt.state = { bots: { a: h.bot, b: other } }
  h.rt.botOf = id => h.rt.state.bots[id]
  const saved = []
  h.rt.save = async () => saved.push(structuredClone(h.rt.state))
  h.rt.mossLiveConfig('a')
  assert.equal(h.bot.mossLive, undefined, 'status/config reads must not allocate')
  await Promise.all([h.rt.ensureMossLiveVoice('a'), h.rt.ensureMossLiveVoice('b')])
  assert.equal(saved.length, 2)
  assert.notEqual(h.bot.mossLive.voiceId, other.mossLive.voiceId)
  const voice = h.bot.mossLive.voiceId
  h.bot.role = 'A different role'
  await h.rt.ensureMossLiveVoice('a')
  assert.equal(h.bot.mossLive.voiceId, voice)
  assert.equal(saved.length, 2)
  other.mossLive.voiceId = voice
  await h.rt.ensureMossLiveVoice('b')
  assert.equal(other.mossLive.voiceId, voice)
})

test('an explicit voice gender in the role chooses only the verified matching candidate', async () => {
  const h = setup()
  h.bot.role = 'Teacher using a male voice'
  h.rt.save = async () => {}
  await h.rt.ensureMossLiveVoice('a')
  assert.equal(h.bot.mossLive.voiceId, '6cc93520-3207-4f7a-bca9-2d560b9c306b')
})

test('automatic assignment rechecks readonly and late manual changes after loading', async () => {
  const h = setup(), loading = Promise.withResolvers()
  h.rt.load = () => loading.promise
  let saves = 0
  h.rt.save = async () => { saves++ }
  const pending = h.rt.ensureMossLiveVoice('a')
  h.bot.mossLive = { voiceId: '6cc93520-3207-4f7a-bca9-2d560b9c306b', style: 'Keep this' }
  loading.resolve()
  await pending
  assert.equal(saves, 0)
  delete h.bot.mossLive.voiceId
  h.rt.readOnly = () => 'Read only'
  await assert.rejects(h.rt.ensureMossLiveVoice('a'), /read.only/i)
  assert.equal(saves, 0)
})

test('theme follows the Bot character until that Bot has a manual override', async () => {
  const h = setup()
  h.bot.color = 'green'
  assert.equal(h.rt.mossLiveTheme('a'), 'green')
  h.bot.mossLive = { theme: 'violet' }
  assert.equal(h.rt.mossLiveTheme('a'), 'violet')
  h.bot.color = 'red'
  assert.equal(h.rt.mossLiveTheme('a'), 'violet')
  delete h.bot.mossLive.theme
  assert.equal(h.rt.mossLiveTheme('a'), 'red')
})

test('live safety instruction survives a maximum length Bot prompt and style', () => {
  const h = setup()
  h.bot.instructions = 'A'.repeat(16000)
  h.bot.mossLive = { style: 'B'.repeat(2000) }
  const config = h.rt.mossLiveConfig('a')
  assert.ok([...config.instructions].length <= 16000)
  assert.match(config.instructions, /Do not claim that a task was executed/)
  assert.match(config.instructions, /B{2000}/)
})

test('prepare is an authenticated explicit write and returns the persisted voice configuration', async () => {
  const h = setup(), records = []
  h.rt.save = async () => records.push(structuredClone(h.bot))
  const prepare = mossLiveRoutes(h.rt)['speech-live-prepare'].handler
  const request = { body: { botId: 'a' }, meta: { mossLivePeer: h.owner } }
  const response = await prepare(request)
  assert.equal(records.length, 1)
  assert.equal(response.config.voiceId, records[0].mossLive.voiceId)
  assert.equal(response.theme, h.rt.mossLiveTheme('a'))
  assert.equal(response.readOnly, false)
  await prepare(request)
  assert.equal(records.length, 1)
})

for (const rejected of ['no-meta', 'api-owner', 'remote', 'readonly', 'no-key', 'unavailable']) test(`prepare refuses ${rejected} before assigning or saving a voice`, async () => {
  const h = setup()
  let saves = 0
  h.rt.save = async () => { saves++ }
  const request = { body: { botId: 'a' }, meta: { mossLivePeer: h.owner } }
  if (rejected === 'no-meta') request.meta = undefined
  if (rejected === 'api-owner') request.meta.mossLivePeer = { ...h.owner, id: 'api' }
  if (rejected === 'remote') request.remote = true
  if (rejected === 'readonly') h.rt.readOnly = () => 'Read only'
  if (rejected === 'no-key') h.rt.mossLiveStatus = async () => ({ available: true, configured: false })
  if (rejected === 'unavailable') h.rt.mossLiveStatus = async () => ({ available: false, configured: true })
  await assert.rejects(mossLiveRoutes(h.rt)['speech-live-prepare'].handler(request))
  assert.equal(h.bot.mossLive, undefined)
  assert.equal(saves, 0)
})

test('prepare rechecks its owner lease after queued load before mutating the Bot', async () => {
  const h = setup(), delayed = Promise.withResolvers()
  const ownerAbort = new AbortController()
  h.owner.signal = ownerAbort.signal
  let loads = 0
  h.rt.load = () => ++loads > 1 ? delayed.promise : Promise.resolve()
  let saves = 0
  h.rt.save = async () => { saves++ }
  const pending = mossLiveRoutes(h.rt)['speech-live-prepare'].handler({ body: { botId: 'a' }, meta: { mossLivePeer: h.owner } })
  for (let i = 0; i < 8; i++) await Promise.resolve()
  ownerAbort.abort(); delayed.resolve()
  await assert.rejects(pending, /authenticated window/)
  assert.equal(saves, 0)
  assert.equal(h.bot.mossLive, undefined)
})

test('failed automatic voice persistence rolls back only its own assignment', async () => {
  const h = setup()
  h.bot.mossLive = { style: 'Original' }
  h.rt.save = async () => { throw new Error('Disk unavailable') }
  await assert.rejects(h.rt.ensureMossLiveVoice('a'), /Disk unavailable/)
  assert.deepEqual(h.bot.mossLive, { style: 'Original' })
  h.rt.save = async () => { h.bot.mossLive = { voiceId: '6cc93520-3207-4f7a-bca9-2d560b9c306b' }; throw new Error('Disk unavailable') }
  await assert.rejects(h.rt.ensureMossLiveVoice('a'))
  assert.equal(h.bot.mossLive.voiceId, '6cc93520-3207-4f7a-bca9-2d560b9c306b')
})
