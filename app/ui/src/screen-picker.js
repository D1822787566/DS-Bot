import { createElement as h, useEffect, useRef, useState } from 'react'
import { Dialog } from '../../../ds-bot/src/client/ui/dialog.js'
import { t } from '../../../ds-bot/src/client/i18n.js'

// Mounting only subscribes. The native chooser request can originate only from
// getDisplayMedia in the user's explicit screen-share click stack.
export function ScreenPickerHost({ bridge = globalThis.dsBotApp?.screenPicker, initialRequest = null }) {
  const [request, setRequest] = useState(initialRequest)
  const current = useRef(initialRequest)
  useEffect(() => {
    if (typeof bridge?.subscribe !== 'function') return undefined
    const off = bridge.subscribe(value => {
      if (value?.closed) {
        if (current.current?.ticket === value.ticket) { current.current = null; setRequest(null) }
        return
      }
      if (typeof value?.ticket !== 'string' || !Array.isArray(value.sources)) return
      current.current = value
      setRequest(value)
    })
    return () => { off?.(); current.current = null; bridge.cancel() }
  }, [bridge])
  const choose = token => {
    if (!request || current.current !== request) return
    current.current = null
    setRequest(null)
    bridge.choose(request.ticket, token)
  }
  if (!request) return null
  return h(Dialog, { label: t('Choose what to share'), title: t('Choose what to share'), onClose: () => choose(null), size: 'lg' },
    h('p', null, t('Only the selected source is shared. System audio is not included.')),
    h('div', { className: 'bt-list' }, request.sources.map(source => h('button', {
      key: source.token, type: 'button', className: 'bt-soft', onClick: () => choose(source.token),
      'aria-label': source.name || t(source.kind === 'window' ? 'Window' : 'Screen'),
    }, source.thumbnail ? h('img', { src: source.thumbnail, alt: '', width: 160, height: 100 }) : null, source.name))))
}

export function ScreenPickerGate() {
  const bridge = globalThis.dsBotApp?.screenPicker
  const [request, setRequest] = useState(null)
  useEffect(() => {
    if (!bridge?.subscribe) return undefined
    return bridge.subscribe(value => setRequest(previous => value?.closed
      ? previous?.ticket === value.ticket ? null : previous
      : value))
  }, [bridge])
  return request ? h(ScreenPickerHost, { bridge, initialRequest: request }) : null
}
