import { INKS, isHex } from '../inks.js'

// Only these two examples are identified by the public realtime reference.
// https://platform.moss.cn/docs/reference/moss-live/ (checked 2026-12-16).
// This is a verified subset, not the account's complete/custom voice catalogue.
export const MOSS_LIVE_VOICES = Object.freeze([
  Object.freeze({ id: '6c3152b1-1d4f-4e49-ade3-09f447712fec', name: 'Nuannuan', gender: 'female' }),
  Object.freeze({ id: '6cc93520-3207-4f7a-bca9-2d560b9c306b', name: 'Mumu', gender: 'male' }),
])
export const MOSS_LIVE_THEME_IDS = Object.freeze(Object.keys(INKS))
const fields = new Set(['voiceId', 'style', 'theme', 'replyLanguage'])
const languages = new Set(['zh', 'en', 'ja', 'ko', 'de', 'fr', 'es', 'ru', 'it', 'pt', 'tr', 'el', 'id', 'ms'])
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function cleanMossLivePatch(input) {
  if (input === null) return null
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !fields.has(key))) throw new Error('Invalid realtime voice settings')
  const output = {}
  for (const [key, raw] of Object.entries(input)) {
    if (raw === undefined) continue
    if (raw === null || raw === '') { output[key] = null; continue }
    if (typeof raw !== 'string') throw new Error('Invalid realtime voice setting')
    const value = raw.trim()
    if (key === 'voiceId' && !uuid.test(value)) throw new Error('Use a MOSS voice ID')
    if (key === 'style' && [...value].length > 2000) throw new Error('Voice style must be at most 2000 characters')
    if (key === 'theme' && !Object.hasOwn(INKS, value) && !isHex(value)) throw new Error('Choose a voice theme color')
    if (key === 'replyLanguage' && !languages.has(value)) throw new Error('Choose a supported voice reply language')
    output[key] = value || null
  }
  return output
}

export function applyMossLivePatch(previous, patch) {
  if (patch === null) return undefined
  const next = { ...previous }
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete next[key]
    else next[key] = value
  }
  return Object.keys(next).length ? next : undefined
}

export function chooseMossLiveVoice(bot, bots = []) {
  if (bot.mossLive?.voiceId) return bot.mossLive.voiceId
  const role = `${bot.role ?? ''}\n${bot.instructions ?? ''}`
  const female = /女声|女性声音|\bfemale voice\b/i.test(role)
  const male = /男声|男性声音|\bmale voice\b/i.test(role)
  const choices = female !== male ? MOSS_LIVE_VOICES.filter(voice => voice.gender === (female ? 'female' : 'male')) : MOSS_LIVE_VOICES
  const counts = new Map(choices.map(voice => [voice.id, 0]))
  for (const other of bots) if (other.id !== bot.id && counts.has(other.mossLive?.voiceId)) counts.set(other.mossLive.voiceId, counts.get(other.mossLive.voiceId) + 1)
  return choices.reduce((best, voice) => counts.get(voice.id) < counts.get(best.id) ? voice : best).id
}
