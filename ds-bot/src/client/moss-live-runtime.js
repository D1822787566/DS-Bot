import { MossLiveSession } from '../shared/moss-live/session.js'
import { createMossLivePlayer } from './moss-live-player.js'

const MAX_FRAME = 2 * 1024 * 1024

// The supplied factory owns the authenticated host transport. This module has
// no URL or credential inputs and never constructs a browser WebSocket itself.
export function createMossLiveRuntime({ config, openSocket, createPlayer = createMossLivePlayer, onTask = () => {}, onState = () => {}, onError = () => {}, onControl = () => {}, closeTimeoutMs = 5000 }) {
  if (typeof openSocket !== 'function') throw new TypeError('An authenticated transport factory is required')
  const session = new MossLiveSession(config)
  let current = null
  let opening = false
  let openingController = null
  let generation = 0
  let microphoneEnabled = false
  const tasks = new Map()
  let ending = null

  const snapshot = () => ({ ...session.snapshot(), microphoneEnabled, tasks: [...tasks.values()].map(task => ({ ...task })) })
  const owns = lease => current === lease && lease.generation === generation
  const notify = () => onState(snapshot())

  const disconnect = async () => {
    const own = ++generation
    openingController?.abort()
    openingController = null
    microphoneEnabled = false
    const pending = ending
    ending = null
    if (pending) clearTimeout(pending.timer)
    const lease = current
    current = null
    if (lease) session.disconnect(lease.epoch)
    const disconnected = snapshot()
    if (lease) {
      for (const [event, listener] of lease.listeners) lease.socket.removeEventListener(event, listener)
      try { lease.socket.close() } catch { /* transport already closed */ }
      try { await lease.player.close() } catch { onError('audio_unavailable') }
    }
    if (pending) pending.resolve(disconnected)
    if (own === generation) notify()
  }
  const fail = (lease, code) => {
    if (!owns(lease)) return
    onError(code)
    void disconnect()
  }
  const send = (lease, value) => {
    if (!owns(lease)) return false
    if (lease.socket.readyState !== 1 || lease.socket.bufferedAmount > MAX_FRAME) { fail(lease, 'connection_backpressure'); return false }
    try {
      lease.socket.send(value instanceof Uint8Array ? value : JSON.stringify(value))
      return true
    } catch { fail(lease, 'connection_unavailable'); return false }
  }
  const apply = (lease, output) => {
    if (!owns(lease)) return
    for (const message of output.messages) if (!send(lease, message)) return
    for (const effect of output.audio) {
      if (!owns(lease)) return
      if (effect.type === 'flush') lease.player.flush(effect)
      if (effect.type === 'audio') void Promise.resolve(lease.player.enqueue(effect)).catch(() => fail(lease, 'audio_unavailable'))
    }
    if (!owns(lease)) return
    for (const task of output.tasks) onTask(task)
    notify()
  }
  const requireReady = () => {
    if (ending) throw new Error('call is closing')
    if (!current || session.snapshot().state !== 'ready') throw new Error('connection is not ready')
    return current
  }

  const open = async ({ resume = false } = {}) => {
    if (current || opening) throw new Error('a connection is already open')
    opening = true
    const own = ++generation
    const controller = new AbortController()
    openingController = controller
    let socket
    try {
      // Factories resolve only when their transport is usable. Authentication
      // and an open timeout stay in the host, outside the renderer boundary.
      socket = await openSocket({ botId: session.snapshot().botId, sessionId: resume ? session.snapshot().sessionId : null, signal: controller.signal })
      if (own !== generation) { socket.close(); return }
      if (socket.readyState !== 1) throw new Error('transport_not_open')
      socket.binaryType = 'arraybuffer'
      if (!resume) tasks.clear()
      const opened = session.open({ resume })
      const lease = { socket, epoch: opened.epoch, generation: own, listeners: [], player: null }
      current = lease
      microphoneEnabled = false
      lease.player = createPlayer({
        onChunkPlayed: ref => { if (owns(lease)) apply(lease, session.chunkPlayed(lease.epoch, ref)) },
        onStopped: ref => { if (owns(lease)) apply(lease, session.stopped(lease.epoch, ref)) },
        onError: () => fail(lease, 'audio_unavailable'),
      })
      const listen = (event, listener) => { socket.addEventListener(event, listener); lease.listeners.push([event, listener]) }
      listen('message', event => {
        if (!owns(lease)) return
        try {
          let output
          if (typeof event.data === 'string') {
            if (event.data.length > MAX_FRAME) throw new Error('oversize_frame')
            const message = JSON.parse(event.data)
            if (['screen-configured', 'screen-error', 'screen-reminders', 'task-update'].includes(message?.kind)) {
              if (message.kind === 'task-update' && message.task && typeof message.task.delegationId === 'string'
                && message.task.delegationId.length > 0 && message.task.delegationId.length <= 1024
                && typeof message.task.status === 'string' && message.task.status.length <= 64
                && typeof message.task.text === 'string' && message.task.text.length <= 2000) {
                tasks.set(message.task.delegationId, { delegationId: message.task.delegationId, status: message.task.status,
                  text: message.task.text, ...(Number.isSafeInteger(message.task.sequence) ? { sequence: message.task.sequence } : {}),
                  deliverables: Array.isArray(message.task.deliverables) ? message.task.deliverables.slice(0, 16).map(file => ({
                    fileRef: typeof file?.fileRef === 'string' ? file.fileRef.slice(0, 256) : null,
                    name: typeof file?.name === 'string' ? file.name.slice(0, 256) : '',
                    mime: typeof file?.mime === 'string' ? file.mime.slice(0, 128) : '',
                    size: Number.isSafeInteger(file?.size) && file.size >= 0 ? file.size : null,
                  })) : [] })
                while (tasks.size > 64) tasks.delete(tasks.keys().next().value)
              }
              onControl(message); notify(); return
            }
            output = session.receive(lease.epoch, message)
          } else {
            const bytes = event.data instanceof ArrayBuffer ? new Uint8Array(event.data) : event.data
            if (!(bytes instanceof Uint8Array) || bytes.byteLength > MAX_FRAME) throw new Error('invalid_binary_frame')
            output = session.audio(lease.epoch, bytes)
          }
          apply(lease, output)
          const state = session.snapshot().state
          if (state === 'closed') void disconnect()
          if (state === 'failed') fail(lease, 'configuration_failed')
        } catch { fail(lease, 'invalid_realtime_frame') }
      })
      listen('close', () => fail(lease, 'connection_closed'))
      listen('error', () => fail(lease, 'connection_unavailable'))
      apply(lease, { messages: opened.messages, audio: [], tasks: [] })
    } catch {
      if (own === generation) {
        if (current) await disconnect()
        else socket?.close()
        onError('connection_unavailable')
        throw new Error('Realtime connection is unavailable')
      }
    } finally { if (openingController === controller) openingController = null; opening = false }
  }

  const sendText = message => { const lease = requireReady(); apply(lease, session.sendText(message)) }
  const screenControl = message => {
    const lease = requireReady()
    if (!['screen.prepare', 'screen.state', 'screen.frame', 'screen.reminders'].includes(message?.action)) throw new TypeError('Invalid screen control')
    return send(lease, message)
  }
  const stopAnswer = () => { const lease = requireReady(); apply(lease, session.cancelAnswer()) }
  const setMicrophone = enabled => {
    const lease = requireReady()
    if (typeof enabled !== 'boolean') throw new TypeError('microphone state must be boolean')
    if (send(lease, { action: 'mic_state', enabled })) microphoneEnabled = enabled
    notify()
  }
  const sendAudio = bytes => {
    const lease = requireReady()
    if (!microphoneEnabled) throw new Error('microphone forwarding is disabled')
    if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length % 2 || bytes.length > 32000) throw new TypeError('Invalid PCM input frame')
    send(lease, bytes.slice())
  }
  const end = () => {
    if (ending) return ending.promise
    const lease = requireReady()
    microphoneEnabled = false
    let resolve
    const promise = new Promise(done => { resolve = done })
    ending = { promise, resolve, timer: setTimeout(() => { onError('close_receipt_timeout'); void disconnect() }, closeTimeoutMs) }
    send(lease, { action: 'session.close' })
    notify()
    return promise
  }
  return { open, disconnect, snapshot, sendText, stopAnswer, setMicrophone, sendAudio, screenControl, end }
}
