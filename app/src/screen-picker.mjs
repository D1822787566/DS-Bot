import { randomUUID } from 'node:crypto'

export const SCREEN_PICKER = Object.freeze({ request: 'ds-bot:screen-picker', reply: 'ds-bot:screen-picker-reply', cancel: 'ds-bot:screen-picker-cancel', closed: 'ds-bot:screen-picker-closed' })

// This seam serves only the trusted main frame's own display-media request.
// It never grants audio and never changes the Bot browser guests' denied session.
export function installScreenPicker({ window, origin, ipcMain, getSources, platform = process.platform, setTimer = setTimeout, clearTimer = clearTimeout, timeoutMs = 30000 }) {
  const contents = window.webContents, storage = contents.session
  if (platform !== 'win32' || typeof storage?.setDisplayMediaRequestHandler !== 'function') return () => {}
  let pending = null, stopped = false
  const sameOrigin = value => { try { const url = new URL(value); return url.origin === origin && !url.username && !url.password } catch { return false } }
  const liveFrame = frame => !stopped && !contents.isDestroyed() && frame === contents.mainFrame
    && !frame?.isDestroyed?.() && sameOrigin(frame.url) && sameOrigin(contents.getURL())
  const trusted = event => event?.sender === contents && event.senderFrame === contents.mainFrame && liveFrame(event.senderFrame)
  const notify = (channel, body) => { try { if (!contents.isDestroyed()) contents.send(channel, body) } catch { /* renderer went away */ } }
  const finish = (lease, source = null) => {
    if (pending !== lease) return
    pending = null
    clearTimer(lease.timer)
    lease.sources.clear()
    notify(SCREEN_PICKER.closed, { ticket: lease.ticket })
    try { lease.callback(source ? { video: { id: source.id, name: source.name } } : null) } catch { /* frame was destroyed */ }
  }
  const cancel = () => { if (pending) finish(pending) }
  const choose = (event, body) => {
    if (!trusted(event) || !pending || body?.ticket !== pending.ticket) return
    const lease = pending
    const source = typeof body.token === 'string' ? lease.sources.get(body.token) : null
    finish(lease, source && liveFrame(lease.frame) ? source : null)
  }
  const onCancel = event => { if (trusted(event)) cancel() }
  const navigation = (_event, _url, _inPlace, mainFrame) => { if (mainFrame !== false) cancel() }
  storage.setDisplayMediaRequestHandler((request, callback) => {
    if (pending || !liveFrame(request.frame) || !sameOrigin(request.securityOrigin) || request.userGesture !== true || request.videoRequested !== true || request.audioRequested !== false) { callback(null); return }
    const lease = { callback, frame: request.frame, ticket: randomUUID(), sources: new Map() }
    pending = lease
    lease.timer = setTimer(() => finish(lease), timeoutMs)
    lease.timer?.unref?.()
    void Promise.resolve().then(() => getSources({ types: ['window', 'screen'], thumbnailSize: { width: 240, height: 150 }, fetchWindowIcons: false })).then(sources => {
      if (pending !== lease || !liveFrame(lease.frame)) return
      const choices = []
      for (const source of sources.slice(0, 100)) {
        if (typeof source?.id !== 'string' || !/^(screen|window):/.test(source.id)) continue
        const token = randomUUID()
        lease.sources.set(token, { id: source.id, name: String(source.name ?? '').slice(0, 256) })
        const thumbnail = source.thumbnail?.toDataURL?.()
        choices.push({ token, name: String(source.name ?? '').slice(0, 256), kind: source.id.startsWith('window:') ? 'window' : 'screen', thumbnail: typeof thumbnail === 'string' && thumbnail.startsWith('data:image/png;base64,') && thumbnail.length <= 300000 ? thumbnail : null })
      }
      if (!choices.length) { finish(lease); return }
      notify(SCREEN_PICKER.request, { ticket: lease.ticket, sources: choices })
    }, () => finish(lease)).catch(() => finish(lease))
  }, { useSystemPicker: false })
  ipcMain.on(SCREEN_PICKER.reply, choose)
  ipcMain.on(SCREEN_PICKER.cancel, onCancel)
  contents.on('did-start-navigation', navigation)
  contents.on('render-process-gone', cancel)
  contents.on('destroyed', cancel)
  window.on('closed', cancel)
  return () => {
    cancel(); stopped = true
    ipcMain.removeListener(SCREEN_PICKER.reply, choose); ipcMain.removeListener(SCREEN_PICKER.cancel, onCancel)
    contents.removeListener('did-start-navigation', navigation); contents.removeListener('render-process-gone', cancel); contents.removeListener('destroyed', cancel)
    window.removeListener('closed', cancel)
    try { storage.setDisplayMediaRequestHandler(null) } catch { /* session already gone */ }
  }
}
