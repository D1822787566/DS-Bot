import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createMossLiveController } from '../src/client/moss-live-controller.js'
import { createMossLiveScreen } from '../src/client/moss-live-screen.js'

function screenSetup() {
  let callbacks, screenCallbacks, permission, screenState = { enabled: false, opening: false }, stopped = 0
  const controls = [], errors = [], voiceErrors = [], states = []
  const state = { state: 'disconnected', microphoneEnabled: false }
  let now = 1000
  const update = () => callbacks.onState({ ...state })
  const controller = createMossLiveController({ botId: 'a', voiceId: 'v' }, {
    openSocket: () => {}, now: () => now, onState: value => states.push(value), onScreenError: value => errors.push(value), onError: value => voiceErrors.push(value),
    createRuntime: options => { callbacks = options; return {
      snapshot: () => ({ ...state }), open: async () => { state.state = 'ready'; update() },
      disconnect: async () => { state.state = 'disconnected'; update() }, end: async () => { state.state = 'closing'; update() },
      setMicrophone() {}, sendAudio() {}, sendText() {}, stopAnswer() {},
      screenControl: message => { controls.push(message); return true },
    } },
    createScreen: options => { screenCallbacks = options; return {
      snapshot: () => ({ ...screenState }),
      start() {
        screenState = { enabled: false, opening: true }; options.onState?.(screenState)
        permission = Promise.withResolvers()
        return permission.promise.then(async allowed => {
          if (!allowed || !screenState.opening) return false
          try { await options.negotiate(); if (!screenState.opening) return false
            screenState = { enabled: true, opening: false }; options.setEnabled(true); options.onState?.(screenState); return true
          } catch { return false }
        })
      },
      stop() { stopped++; if (screenState.enabled) options.setEnabled(false); screenState = { enabled: false, opening: false }; options.onState?.(screenState) },
    } },
  })
  return { controller, controls, errors, voiceErrors, states, state, update,
    permission: () => permission.resolve(true), ready: () => callbacks.onControl({ kind: 'screen-configured', config: { codec: 'vp8' } }),
    error: () => screenCallbacks.onError('PRIVATE_CODEC'), hostError: () => callbacks.onControl({ kind: 'screen-error' }),
    frame: value => screenCallbacks.onFrame(value), samples: () => screenCallbacks.sampleClock(),
    advance: ms => { now += ms }, stopped: () => stopped,
    tick: async () => { for (let i = 0; i < 15; i++) await Promise.resolve() },
  }
}

test('screen is device-inert until an explicit start and negotiates host-owned video before enabling', async () => {
  const h = screenSetup(); await h.controller.open()
  assert.deepEqual(h.controls, []); assert.equal(h.controller.snapshot().screenEnabled, false)
  const opening = h.controller.screen(true)
  assert.equal(h.controller.snapshot().screenBusy, true)
  h.permission(); await h.tick()
  assert.deepEqual(h.controls, [{ action: 'screen.prepare' }])
  h.ready(); assert.equal(await opening, true)
  assert.equal(h.controller.snapshot().screenEnabled, true)
  assert.deepEqual(h.controls.at(-1), { action: 'screen.state', enabled: true })
  assert.equal(h.frame({ bytes: new Uint8Array([1, 2, 3]), keyFrame: true, captureSamples: 16000 }), true)
  assert.deepEqual(h.controls.at(-1), { action: 'screen.frame', data: 'AQID', keyFrame: true, captureSamples: 16000 })
  await h.controller.screen(false)
  assert.equal(h.controller.snapshot().screenEnabled, false)
  assert.deepEqual(h.controls.at(-1), { action: 'screen.state', enabled: false })
  const again = h.controller.screen(true); h.permission(); await h.tick(); h.ready()
  assert.equal(await again, true); await h.controller.disconnect()
})
test('disconnect and hangup synchronously revoke screen; late permissions and negotiation cannot enable it', async () => {
  for (const phase of ['permission', 'negotiation', 'enabled']) {
    const h = screenSetup(); await h.controller.open(); const pending = h.controller.screen(true)
    if (phase !== 'permission') { h.permission(); await h.tick() }
    if (phase === 'enabled') { h.ready(); await pending }
    const closing = phase === 'enabled' ? h.controller.end() : h.controller.disconnect()
    assert.equal(h.controller.snapshot().screenEnabled, false); assert.ok(h.stopped() > 0)
    if (phase === 'permission') h.permission()
    h.ready(); await closing
    if (phase !== 'enabled') assert.equal(await pending, false)
    await h.controller.open({ resume: true }); assert.equal(h.controller.snapshot().screenEnabled, false)
    assert.equal(h.frame({ bytes: new Uint8Array([1]), keyFrame: true, captureSamples: 1 }), false)
  }
})
test('screen errors stay separate from voice and sanitized; call clock resets only on reconnect', async () => {
  const h = screenSetup(); await h.controller.open(); h.advance(1000)
  const pending = h.controller.screen(true); h.permission(); await h.tick(); h.ready(); await pending
  assert.equal(h.samples(), 16000); h.advance(500); assert.equal(h.samples(), 24000)
  h.error(); assert.equal(h.controller.snapshot().screenEnabled, false)
  assert.equal(h.controller.snapshot().state, 'ready'); assert.deepEqual(h.voiceErrors, [])
  assert.deepEqual(h.errors, ['screen_unavailable']); assert.equal(h.controller.snapshot().screenError, 'screen_unavailable')
  await h.controller.disconnect(); await h.controller.open({ resume: true }); assert.equal(h.samples(), 0)
})
test('cancelled same-call negotiation cannot satisfy a new sharing attempt with a late receipt', async () => {
  const h = screenSetup(); await h.controller.open(); const pending = h.controller.screen(true)
  h.permission(); await h.tick(); await h.controller.screen(false); assert.equal(await pending, false)
  assert.equal(await h.controller.screen(true), false)
  h.ready()
  const next = h.controller.screen(true); h.permission(); await h.tick(); h.hostError()
  assert.equal(await next, false); assert.equal(h.controller.snapshot().state, 'ready')
})
test('controller with production screen adapter preserves permission activation and releases late fake devices', async () => {
  for (const revokeAt of ['permission', 'negotiation', 'encoder']) {
    let callbacks, resolvePermission, output, stopped = 0, cancelled = 0, pickerCalls = 0, screenErrors = 0
    const controls = []; const state = { state: 'disconnected', microphoneEnabled: false }
    const track = new EventTarget(); track.stop = () => stopped++
    const stream = { getTracks: () => [track], getVideoTracks: () => [track], getAudioTracks: () => [] }
    const pendingRead = Promise.withResolvers()
    const tick = async () => { for (let i = 0; i < 20; i++) await Promise.resolve() }
    const controller = createMossLiveController({ botId: 'bot', voiceId: 'voice' }, {
      openSocket: () => {}, revokeScreenPicker: () => cancelled++, onScreenError: () => screenErrors++,
      createRuntime: opts => { callbacks = opts; return {
        snapshot: () => ({ ...state }), open: async () => { state.state = 'ready'; opts.onState(state) },
        disconnect: async () => { state.state = 'disconnected'; opts.onState(state) }, end: async () => {},
        sendText() {}, stopAnswer() {}, screenControl: value => { controls.push(value); return true },
      } },
      createScreen: opts => createMossLiveScreen({ ...opts,
        getDisplayMedia: () => { pickerCalls++; return new Promise(resolve => { resolvePermission = resolve }) },
        createProcessor: () => ({ readable: { getReader: () => ({ read: () => pendingRead.promise, cancel: async () => { pendingRead.resolve({ done: true }) }, releaseLock() {} }) } }),
        createEncoder: value => { output = value; return { encodeQueueSize: 0, close() {}, configure() {}, encode() {} } },
      }),
    })
    await controller.open(); const sharing = controller.screen(true)
    assert.equal(pickerCalls, 1, 'native permission invoked before screen() returns')
    if (revokeAt === 'permission') await controller.disconnect()
    resolvePermission(stream); await tick()
    if (revokeAt === 'negotiation') await controller.disconnect()
    callbacks.onControl({ kind: 'screen-configured', config: { codec: 'vp8', fps: 5, bitrate_kbps: 450, max_long_side: 960, keyframe_interval_ms: 2000 } })
    if (revokeAt === 'encoder') { assert.equal(await sharing, true); output.error(new Error('PRIVATE_ENCODER')); assert.equal(screenErrors, 1) }
    else assert.equal(await sharing, false)
    assert.equal(controller.snapshot().screenEnabled, false); assert.ok(stopped > 0); assert.ok(cancelled > 0)
    if (revokeAt !== 'encoder') assert.equal(controls.some(value => value.action === 'screen.state' && value.enabled), false)
    await controller.disconnect()
  }
})

const setup = () => {
  const events = [], errors = []
  let callbacks, captureCallbacks, started, stopped = 0
  const state = { state: 'disconnected', microphoneEnabled: false }
  const update = () => callbacks.onState({ ...state })
  const controller = createMossLiveController({ botId: 'a', voiceId: 'v' }, {
    openSocket: () => {}, onError: code => errors.push(code),
    createRuntime: options => { callbacks = options; return {
      snapshot: () => ({ ...state }), open: async () => { state.state = 'ready'; update() },
      disconnect: async () => { state.state = 'disconnected'; state.microphoneEnabled = false; update() },
      end: () => { state.state = 'closing'; state.microphoneEnabled = false; update(); return Promise.resolve() },
      setMicrophone: enabled => { state.microphoneEnabled = enabled; events.push(enabled ? 'mic-on' : 'mic-off'); update() },
      sendAudio: bytes => events.push(bytes.byteLength), sendText() {}, stopAnswer() {},
    } },
    createCapture: options => { captureCallbacks = options; events.push('capture-created'); return {
      start: () => new Promise(resolve => { started = resolve }), stop: () => { stopped++ },
    } },
  })
  return { controller, events, errors, state, update, frame: bytes => captureCallbacks.onFrame(bytes), start: () => started(true), stopped: () => stopped }
}

test('controller is device-inert; connect does not enable the microphone', async () => {
  const h = setup()
  assert.deepEqual(h.events, [])
  await h.controller.open()
  assert.deepEqual(h.events, [])
  const opening = h.controller.microphone(true)
  assert.equal(h.state.microphoneEnabled, false)
  h.update()
  h.start()
  assert.equal(await opening, true)
  assert.equal(h.frame(new Uint8Array(640)), true)
  assert.deepEqual(h.events, ['capture-created', 'mic-on', 640])
  await h.controller.disconnect()
  assert.equal(h.frame(new Uint8Array(640)), false)
  assert.ok(h.stopped() >= 1)
})

test('disconnect during permission waiting cannot reactivate mic on late success', async () => {
  const h = setup()
  await h.controller.open()
  const pending = h.controller.microphone(true)
  await h.controller.disconnect()
  h.start()
  assert.equal(await pending, false)
  assert.equal(h.events.includes('mic-on'), false)
})

test('hangup revokes capture before closing and reconnect never resumes mic', async () => {
  const h = setup()
  await h.controller.open()
  const pending = h.controller.microphone(true)
  h.start(); await pending
  await h.controller.end()
  assert.ok(h.stopped() > 0)
  await h.controller.open({ resume: true })
  assert.equal(h.state.microphoneEnabled, false)
  assert.equal(h.frame(new Uint8Array(640)), false)
})
