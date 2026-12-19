import { createMossLiveRuntime } from './moss-live-runtime.js'
import { createMossLiveSocketFactory } from './moss-live-socket.js'
import { createMossLiveCapture } from './moss-live-capture.js'
import { createMossLiveScreen } from './moss-live-screen.js'

export function createMossLiveController(config, { onState = () => {}, onError = () => {}, onScreenError = () => {},
  createRuntime = createMossLiveRuntime, createCapture = createMossLiveCapture, createScreen = createMossLiveScreen,
  now = () => performance.now(), screenTimeoutMs = 11_000,
  revokeScreenPicker = () => globalThis.dsBotApp?.screenPicker?.cancel?.(),
  openSocket = createMossLiveSocketFactory({ config }), baseUrl = globalThis.document?.baseURI } = {}) {
  let capture = null
  let micStarting = false
  let micGeneration = 0
  let screenCapture = null, screenStarting = false, screenEnabled = false, screenError = null, visualRemindersEnabled = false, visualRemindersBusy = false, visualRemindersError = null, screenGeneration = 0
  let pendingScreen = null, readyAt = null, lastSamples = 0, wasReady = false
  let runtime
  const screenFields = () => ({ screenEnabled, screenBusy: screenStarting, screenError, visualRemindersEnabled, visualRemindersBusy, visualRemindersError })
  const snapshot = () => ({ ...runtime.snapshot(), ...screenFields() })
  const notify = () => onState(snapshot())
  const cancelNegotiation = (forget = false) => {
    if (!pendingScreen) return
    clearTimeout(pendingScreen.timer)
    pendingScreen.cancelled = true
    pendingScreen.reject(new Error('Screen negotiation cancelled'))
    if (forget) pendingScreen = null
  }
  const stopScreen = (forget = false) => {
    const disable = screenEnabled
    screenGeneration++; screenStarting = false; screenEnabled = false
    if (visualRemindersEnabled && runtime?.snapshot().state === 'ready') {
      try { runtime.screenControl({ action: 'screen.reminders', enabled: false }) } catch { /* disconnect revokes policy */ }
      visualRemindersEnabled = false; visualRemindersBusy = false
    }
    try { Promise.resolve(revokeScreenPicker()).catch(() => {}) } catch { /* picker already closed */ }
    cancelNegotiation(forget)
    if (disable && runtime?.snapshot().state === 'ready') {
      try { runtime.screenControl({ action: 'screen.state', enabled: false }) } catch { /* disconnect revokes sharing */ }
    }
    screenCapture?.stop()
  }
  const screenFailed = () => {
    stopScreen(); screenError = 'screen_unavailable'; notify(); onScreenError(screenError)
  }
  const stopCapture = () => { micGeneration++; micStarting = false; capture?.stop() }
  runtime = createRuntime({ config, openSocket,
    onState: state => {
      if (state.state !== 'ready' || (!state.microphoneEnabled && !micStarting)) stopCapture()
      if (state.state === 'ready') {
        if (!wasReady) { readyAt = now(); lastSamples = 0 }
        wasReady = true
      } else { wasReady = false; readyAt = null; stopScreen(true) }
      onState({ ...state, ...screenFields() })
    },
    onError: code => { stopCapture(); stopScreen(true); onError(code) },
    onControl: message => {
      if (message?.kind === 'screen-reminders') {
        visualRemindersBusy = false
        if (message.error) visualRemindersError = message.error
        else { visualRemindersEnabled = message.enabled === true; visualRemindersError = null }
        notify()
        return
      }
      if (!pendingScreen) return
      const pending = pendingScreen
      if (!['screen-configured', 'screen-error'].includes(message?.kind)) return
      pendingScreen = null; clearTimeout(pending.timer)
      if (pending.cancelled) return
      if (message.kind === 'screen-configured') pending.resolve(message.config)
      else { pending.reject(new Error('Screen unavailable')); screenFailed() }
    },
    // Client delegation is consumed by the authenticated host. The renderer
    // receives projected status/feedback only; it must not dispatch or claim
    // that an executor is unavailable.
    onTask: () => {},
  })
  const screen = enabled => {
    if (enabled !== true) { stopScreen(); notify(); return Promise.resolve(false) }
    if (runtime.snapshot().state !== 'ready' || screenStarting || screenEnabled || pendingScreen) return Promise.resolve(false)
    const own = ++screenGeneration
    screenStarting = true; screenError = null
    screenCapture = createScreen({
      negotiate: () => {
        if (own !== screenGeneration || runtime.snapshot().state !== 'ready') return Promise.reject(new Error('Screen revoked'))
        const promise = new Promise((resolve, reject) => {
          const pending = { resolve, reject, cancelled: false }
          pendingScreen = pending
          pending.timer = setTimeout(() => {
            if (pendingScreen !== pending || pending.cancelled) return
            pending.cancelled = true; pending.reject(new Error('Screen negotiation timed out')); screenFailed()
          }, screenTimeoutMs)
          pending.timer.unref?.()
          if (runtime.screenControl({ action: 'screen.prepare' }) === false) {
            pendingScreen = null; clearTimeout(pending.timer); reject(new Error('Screen unavailable'))
          }
        })
        return promise
      },
      setEnabled: value => {
        if (own !== screenGeneration) { if (value) throw new Error('Screen revoked'); return false }
        if (value && (runtime.snapshot().state !== 'ready' || !screenStarting)) return false
        if (runtime.snapshot().state === 'ready' && runtime.screenControl({ action: 'screen.state', enabled: value }) === false) throw new Error('Screen unavailable')
        screenEnabled = value; if (value) screenStarting = false
        notify(); return true
      },
      onFrame: ({ bytes, keyFrame, captureSamples }) => {
        if (own !== screenGeneration || !screenEnabled || runtime.snapshot().state !== 'ready' || !(bytes instanceof Uint8Array) || bytes.byteLength > 512 * 1024) return false
        let binary = ''
        for (let at = 0; at < bytes.length; at += 16384) binary += String.fromCharCode(...bytes.subarray(at, at + 16384))
        return runtime.screenControl({ action: 'screen.frame', data: btoa(binary), keyFrame, captureSamples })
      },
      onError: () => { if (own === screenGeneration) screenFailed() },
      onState: state => { if (own !== screenGeneration) return; screenEnabled = state.enabled === true; screenStarting = state.opening === true; notify() },
      // This is the call's virtual 16 kHz clock, not proof of device A/V sync.
      sampleClock: () => {
        if (readyAt === null) return 0
        lastSamples = Math.max(lastSamples, Math.floor(Math.max(0, now() - readyAt) * 16))
        return lastSamples
      },
    })
    let started
    try { started = screenCapture.start() } catch { screenFailed(); return Promise.resolve(false) }
    notify()
    return Promise.resolve(started).then(value => {
      if (own !== screenGeneration) return false
      screenStarting = false
      screenEnabled = value === true && screenCapture.snapshot().enabled === true && runtime.snapshot().state === 'ready'
      notify(); return screenEnabled
    }, () => { if (own === screenGeneration) screenFailed(); return false })
  }
  const microphone = async enabled => {
    if (enabled !== true) {
      stopCapture()
      if (runtime.snapshot().state === 'ready') runtime.setMicrophone(false)
      return false
    }
    if (runtime.snapshot().state !== 'ready') throw new Error('Connect before enabling the microphone')
    const own = ++micGeneration
    micStarting = true
    capture ??= createCapture({ baseUrl, workletUrl: 'api/bot/moss-live-capture-worklet.js',
      onFrame: bytes => {
        if (runtime.snapshot().state !== 'ready' || !runtime.snapshot().microphoneEnabled) return false
        runtime.sendAudio(bytes)
        return true
      },
      onError: ({ code }) => { void microphone(false); onError(code) },
    })
    const started = await capture.start()
    if (own !== micGeneration || !started || runtime.snapshot().state !== 'ready') {
      if (own === micGeneration) { micStarting = false; capture.stop() }
      return false
    }
    micStarting = false
    runtime.setMicrophone(true)
    return runtime.snapshot().microphoneEnabled
  }
  const visualReminders = async enabled => {
    if (typeof enabled !== 'boolean' || runtime.snapshot().state !== 'ready' || visualRemindersBusy) return false
    visualRemindersBusy = true; visualRemindersError = null; notify()
    try {
      if (runtime.screenControl({ action: 'screen.reminders', enabled }) === false) throw new Error('Visual reminders unavailable')
      return true
    } catch { visualRemindersBusy = false; visualRemindersError = 'visual_reminders_unavailable'; onScreenError?.(visualRemindersError); notify(); return false }
  }
  return { open: options => { stopCapture(); stopScreen(true); return runtime.open(options) },
    snapshot, sendText: runtime.sendText, stopAnswer: runtime.stopAnswer, microphone, screen, visualReminders,
    end: () => { stopCapture(); stopScreen(true); return runtime.end() },
    disconnect: () => { stopCapture(); stopScreen(true); return runtime.disconnect() },
  }
}
