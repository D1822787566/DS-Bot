import { serviceOf } from './services.js'
import { lookOf } from '../shared/characters.js'
import { chooseMossLiveVoice } from '../shared/moss-live/settings.js'

const SAFETY = 'Realtime conversation only. DS Bot manages memory and performs tasks. Do not claim that a task was executed without an execution receipt. Task delegation is not available in this voice mode yet.'
const denied = () => Object.assign(new Error('Realtime voice requires this computer’s authenticated window'), { code: 'bot/forbidden' })

export function mossLiveRequestMeta(ctx, request) {
  try {
    const connection = serviceOf(ctx, 'connection')
    const peer = connection?.admit?.(request)?.peer
    if (peer?.principal?.kind !== 'owner' || peer.signal?.aborted !== false || peer.id !== connection.browserPeer?.id) return undefined
    return { mossLivePeer: peer }
  } catch { return undefined }
}

export function mossLiveRoutes(rt) {
  const authorize = ({ meta, remote }) => {
    const peer = meta?.mossLivePeer
    const browser = serviceOf(rt.ctx, 'connection')?.browserPeer
    if (remote || !peer || peer.id !== browser?.id || peer.principal?.kind !== 'owner' || peer.signal?.aborted !== false) throw denied()
  }
  const status = async request => {
    const state = await rt.mossLiveStatus?.() ?? { available: false, configured: false }
    authorize(request)
    const config = rt.mossLiveConfig(request.body?.botId)
    return { ...state, config, theme: rt.mossLiveTheme(request.body?.botId), readOnly: rt.readOnly?.() !== undefined }
  }
  return {
    'speech-live-history': { readOnly: true, handler: async request => {
      authorize(request)
      await rt.load()
      authorize(request)
      const botId = request.body?.botId
      rt.mossLiveConfig(botId)
      const page = rt.mossLiveHistoryPage(botId, { afterSeq: request.body?.afterSeq ?? 0, limit: request.body?.limit ?? 128 })
      return { ...page, version: rt.mossLiveHistoryVersion(botId) }
    } },
    'speech-live-status': { readOnly: true, handler: async request => {
      authorize(request)
      await rt.load()
      authorize(request)
      return status(request)
    } },
    'speech-live-prepare': { handler: async request => {
      authorize(request)
      await rt.load()
      authorize(request)
      if (rt.readOnly?.() !== undefined) throw new Error('Realtime voice settings are read-only')
      const available = await rt.mossLiveStatus?.()
      authorize(request)
      if (available?.available !== true || available?.configured !== true) throw new Error('Realtime voice is unavailable')
      await rt.ensureMossLiveVoice(request.body?.botId, () => authorize(request))
      authorize(request)
      return status(request)
    } },
  }
}

export function install(rt) {
  const botOf = botId => {
    const bot = rt.botOf?.(botId)
    if (!bot || bot.id !== botId) throw Object.assign(new Error('Choose a Bot for realtime voice'), { code: 'bot/not-found' })
    return bot
  }
  let preparing = Promise.resolve()
  rt.ensureMossLiveVoice = (botId, assertCurrent = () => {}) => {
    const run = preparing.then(async () => {
      await rt.load()
      assertCurrent()
      const bot = botOf(botId)
      if (bot.mossLive?.voiceId) return bot.mossLive.voiceId
      if (rt.readOnly?.() !== undefined) throw new Error('Realtime voice settings are read-only')
      const before = bot.mossLive
      const assigned = { ...before, voiceId: chooseMossLiveVoice(bot, Object.values(rt.state?.bots ?? {})) }
      bot.mossLive = assigned
      try {
        await rt.save({ required: true, beforeCommit: () => {
          assertCurrent()
          if (rt.readOnly?.() !== undefined || botOf(botId) !== bot) throw new Error('Realtime voice settings changed before saving')
        } })
      } catch (error) {
        if (bot.mossLive === assigned) { if (before === undefined) delete bot.mossLive; else bot.mossLive = before }
        throw error
      }
      return bot.mossLive?.voiceId
    })
    preparing = run.catch(() => {})
    return run
  }
  rt.mossLiveTheme = botId => {
    const bot = botOf(botId)
    return bot.mossLive?.theme ?? lookOf(bot).color
  }
  rt.mossLiveConfig = botId => {
    const bot = botOf(botId)
    const name = typeof bot.name === 'string' ? bot.name : 'Bot'
    const role = typeof bot.role === 'string' ? bot.role : ''
    const style = bot.mossLive?.style ? `\nVoice expression preferences (in addition to the Bot persona):\n${[...bot.mossLive.style].slice(0, 2000).join('')}` : ''
    const suffix = `${style}\n${SAFETY}`
    const instructions = `${[...String(bot.instructions ?? '')].slice(0, 16000 - [...suffix].length).join('')}${suffix}`
    return { botId, voiceId: chooseMossLiveVoice(bot, Object.values(rt.state?.bots ?? {})),
      persona: { name, prompt: [...`${name}${role ? ` — ${role}` : ''}`].slice(0, 8000).join('') },
      instructions,
      replyLanguage: bot.mossLive?.replyLanguage ?? 'zh' }
  }
}
