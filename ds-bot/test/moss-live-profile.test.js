import assert from 'node:assert/strict'
import { test } from 'node:test'
import { install as installRoster } from '../src/host/roster.js'
import { cleanMossLivePatch, applyMossLivePatch } from '../src/shared/moss-live/settings.js'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'
const voiceId = '6cc93520-3207-4f7a-bca9-2d560b9c306b'

test('MOSS profile patch validation is bounded and preserves sibling fields', () => {
  assert.equal(typeof cleanMossLivePatch, 'function')
  const initial = { voiceId, style: 'Keep this', theme: 'violet' }
  assert.deepEqual(applyMossLivePatch(initial, cleanMossLivePatch({ style: '  Spoken style  ' })), { ...initial, style: 'Spoken style' })
  assert.deepEqual(applyMossLivePatch(initial, cleanMossLivePatch({ style: null, theme: null })), { voiceId })
  assert.deepEqual(initial, { voiceId, style: 'Keep this', theme: 'violet' })
  for (const patch of [[], 'bad', { unknown: true }, { voiceId: 'bad id' }, { style: 'x'.repeat(2001) }, { theme: 'url(private)' }, { replyLanguage: 'unknown' }]) assert.throws(() => cleanMossLivePatch(patch))
})

const fixture = () => {
  const bot = { id: 'bot', name: 'Tutor', instructions: '', role: '', kickoff: {} }, other = { id: 'other' }, saves = []
  const rt = { ctx: {}, defaults: {}, state: { bots: { bot, other }, rooms: {}, mainBotIds: [] },
    botOf: id => id === 'bot' ? bot : id === 'other' ? other : undefined,
    chatOf: id => id, checkPrivacyChange: async () => {}, checkBotSettingsAccess: (_bot, actor) => { if (actor === 'other') throw new Error('Forbidden') },
    save: async () => saves.push(structuredClone(bot)),
  }
  installRoster(rt)
  return { rt, bot, other, saves }
}

test('existing updateBot route persists the independent profile and merges partial saves', async () => {
  const h = fixture()
  await h.rt.updateBot('bot', { mossLive: { voiceId, style: 'Speak naturally.', theme: 'green' } })
  assert.deepEqual(h.bot.mossLive, { voiceId, style: 'Speak naturally.', theme: 'green' })
  await h.rt.updateBot('bot', { mossLive: { theme: 'violet' } })
  assert.equal(h.bot.mossLive.voiceId, voiceId)
  assert.equal(h.bot.mossLive.style, 'Speak naturally.')
  assert.equal(h.other.mossLive, undefined)
  assert.deepEqual(h.saves.at(-1).mossLive, h.bot.mossLive)
  await h.rt.updateBot('bot', { mossLive: null })
  assert.equal(h.bot.mossLive, undefined)
})

test('profile validation happens before unrelated fields mutate and preserves existing access checks', async () => {
  const h = fixture()
  await assert.rejects(h.rt.updateBot('bot', { role: 'Changed', mossLive: { theme: 'invalid' } }))
  assert.equal(h.bot.role, '')
  assert.equal(h.saves.length, 0)
  await assert.rejects(h.rt.updateBot('bot', { mossLive: { voiceId } }, 'other'), /Forbidden/)
  assert.equal(h.bot.mossLive, undefined)
})

test('Bot profile survives the actual team store save and reload without changing another Bot', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-moss-profile-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({ version: 1, bots: { bot: { id: 'bot', name: 'Tutor', instructions: 'Keep persona', sessionId: 'chat' }, other: { id: 'other', name: 'Other' } }, rooms: {}, mainBotIds: ['bot'] }))
  const contexts = []
  t.after(async () => { for (const context of contexts.reverse()) await context.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const ctx = fakeContext(); contexts.push(ctx)
  const rt = createRuntime(ctx, { home })
  await rt.load()
  await rt.updateBot('bot', { mossLive: { voiceId, style: 'Spoken style', theme: 'violet' } })
  const stored = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.deepEqual(stored.bots.bot.mossLive, { voiceId, style: 'Spoken style', theme: 'violet' })
  assert.equal(stored.bots.other.mossLive, undefined)
  await ctx.dispose(); contexts.pop()
  const second = fakeContext(); contexts.push(second)
  const reloaded = createRuntime(second, { home })
  await reloaded.load()
  assert.deepEqual(reloaded.botOf('bot').mossLive, stored.bots.bot.mossLive)
  assert.equal(reloaded.botOf('bot').instructions, 'Keep persona')
  await reloaded.updateBot('bot', { mossLive: { voiceId: null } })
  const assigned = await reloaded.ensureMossLiveVoice('bot')
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).bots.bot.mossLive.voiceId, assigned)
  assert.equal(reloaded.botOf('bot').mossLive.style, 'Spoken style')
})
