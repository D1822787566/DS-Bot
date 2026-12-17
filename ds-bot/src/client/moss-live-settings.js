import { createElement as h, useEffect, useRef, useState } from 'react'
import { MOSS_LIVE_THEME_IDS, MOSS_LIVE_VOICES } from '../shared/moss-live/settings.js'
import { InlineText, SelectMenu, SettingCard, SettingRow } from './ui/controls.js'
import { t } from './i18n.js'

export function MossLiveSettings({ bot, actions, run, disabled = false, Card = SettingCard }) {
  const [busy, setBusy] = useState(false)
  const current = useRef(null)
  const saving = useRef(null)
  current.current = { id: bot.id, disabled }
  useEffect(() => {
    saving.current = null
    setBusy(false)
    return () => { if (current.current?.id === bot.id) current.current = null; saving.current = null }
  }, [bot.id])
  const save = patch => {
    if (current.current?.id !== bot.id || current.current.disabled || saving.current) return false
    const operation = {}
    saving.current = operation
    setBusy(true)
    return Promise.resolve().then(() => {
      if (current.current?.id !== bot.id || current.current.disabled || saving.current !== operation) return false
      return run(actions.updateBot(bot.id, { mossLive: patch }))
    }).finally(() => {
      if (saving.current !== operation) return
      saving.current = null
      if (current.current?.id === bot.id) setBusy(false)
    })
  }
  const pick = patch => { void Promise.resolve(save(patch)).catch(() => {}) }
  const settings = bot.mossLive ?? {}
  const voices = [{ value: '', label: t('Automatic on next call') }, ...MOSS_LIVE_VOICES.map(voice => ({ value: voice.id, label: `${voice.name} · ${t(voice.gender === 'female' ? 'Female voice' : 'Male voice')}` }))]
  if (settings.voiceId && !MOSS_LIVE_VOICES.some(voice => voice.id === settings.voiceId)) voices.push({ value: settings.voiceId, label: t('Custom voice') })
  const themes = [{ value: '', label: t('From Bot character') }, ...MOSS_LIVE_THEME_IDS.map(color => ({ value: color, label: t(color[0].toUpperCase() + color.slice(1)) }))]
  if (settings.theme && !MOSS_LIVE_THEME_IDS.includes(settings.theme)) themes.push({ value: settings.theme, label: settings.theme })
  const locked = disabled || busy
  return h(Card, { title: t('Realtime voice') },
    h(SettingRow, { label: t('Voice'), hint: t('Automatic choices use the verified public voices and keep the saved result.') },
      h(SelectMenu, { label: t('Voice'), value: settings.voiceId ?? '', options: voices, disabled: locked, onChange: voiceId => pick({ voiceId: voiceId || null }) })),
    h(SettingRow, { label: t('MOSS voice ID'), hint: t('Use a voice ID available to your MOSS account. No preview is played here.'), stack: true },
      h(InlineText, { label: t('MOSS voice ID'), value: settings.voiceId ?? '', placeholder: t('Automatic'), maxLength: 36, disabled: locked, onSave: voiceId => save({ voiceId: voiceId || null }) })),
    h(SettingRow, { label: t('Voice style'), hint: t('Adds spoken expression preferences to this Bot’s existing persona. Clear to inherit the persona.'), stack: true },
      h(InlineText, { label: t('Voice style'), value: settings.style ?? '', placeholder: t('Use natural spoken language…'), multiline: true, maxLength: 2000, disabled: locked, onSave: style => save({ style: style || null }) })),
    h(SettingRow, { label: t('Voice theme'), hint: t('Automatic color follows this Bot’s character.') },
      h(SelectMenu, { label: t('Voice theme'), value: settings.theme ?? '', options: themes, disabled: locked, onChange: theme => pick({ theme: theme || null }) })))
}
