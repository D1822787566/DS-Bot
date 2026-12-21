import { createElement as h, useEffect, useRef, useState } from 'react'
import { BotMark } from './mark.js'
import { useCloseLayer, useEscape } from './overlay-hooks.js'
import { Dialog } from './ui/dialog.js'
import { SelectMenu } from './ui/controls.js'
import { inkFill } from './inks.js'
import { useScrollFade } from './ui/scroll-fade.js'
import { t } from './i18n.js'

const empty = sessionId => ({ sessionId, status: null, snapshot: { state: 'disconnected', transcripts: [], microphoneEnabled: false, screenEnabled: false, visualRemindersEnabled: false }, busy: false, micBusy: false, screenPending: false, reminderBusy: false, screenError: false, reminderError: false, attempted: false, transcriptVisible: true, draft: '', error: false })
const safely = operation => { try { Promise.resolve(operation()).catch(() => {}) } catch { /* teardown must not block closing */ } }
const STATES = { disconnected: 'Disconnected', ready: 'Connected', closing: 'Ending call…', closed: 'Call ended', failed: 'Realtime voice is unavailable' }

export function MossLiveMode({ sessionId, paneLeft, roster, actions, mode = 'moss-live', embedded = false, collapsed = false }) {
  const bot = roster.byId[sessionId]
  const name = bot?.name ?? t('Bot')
  const [model, setModel] = useState(() => empty(sessionId))
  const owner = useRef(null)
  const selected = useRef(null)
  const transcript = useRef(null)
  useScrollFade(transcript, { active: model.transcriptVisible, syncKey: sessionId })
  selected.current = { sessionId, actions }
  const selectedLease = () => owner.current?.sessionId === sessionId && owner.current.actions === actions ? owner.current : null
  const live = lease => lease?.active && owner.current === lease && selected.current.sessionId === lease.sessionId && selected.current.actions === lease.actions
  const update = (lease, patch) => { if (live(lease)) setModel(value => ({ ...value, ...patch })) }
  const mute = lease => safely(() => lease.controller?.microphone(false))
  const stopSharing = lease => {
    if (!lease) return
    lease.screenOperation++
    lease.screenPending = false
    safely(() => lease.controller?.screen(false))
  }
  const dispose = lease => {
    if (!lease?.active) return
    lease.active = false
    stopSharing(lease)
    mute(lease)
    if (!lease.owner) safely(() => lease.controller?.disconnect())
    else lease.surface?.detach?.()
  }
  useEffect(() => {
    const lease = { sessionId, actions, owner: actions.mossLiveCallOwner?.(), surface: null, active: true, controller: null, busy: false, micBusy: false, screenPending: false, screenOperation: 0, reminderBusy: false, operation: 0, closing: false, draft: '' }
    owner.current = lease
    setModel(empty(sessionId))
    void Promise.resolve().then(() => actions.mossLiveStatus(sessionId)).then(status => {
      if (!live(lease)) return
      lease.status = status
      update(lease, { status })
    }, () => update(lease, { status: { available: false, configured: false }, error: true }))
    return () => dispose(lease)
  }, [sessionId, actions])

  const collapse = () => actions.collapseMossLive?.(sessionId)
  const expand = () => actions.expandMossLive?.(sessionId)
  const close = () => {
    if (embedded) { collapse(); return }
    if (selected.current.sessionId !== sessionId || selected.current.actions !== actions) return
    const lease = selectedLease()
    dispose(lease)
    if (lease?.owner) safely(() => lease.owner.disconnect())
    actions.closeVoice()
  }
  const switchBot = id => {
    const lease = selectedLease()
    if (!live(lease) || id === sessionId || !roster.byId[id]?.id) return
    dispose(lease)
    if (lease.owner) safely(() => lease.owner.selectBot(id))
    actions.openMossLive(id)
  }
  useEscape(close)
  useCloseLayer(close)
  const failure = lease => {
    if (!live(lease)) return
    update(lease, { error: true })
  }
  const publish = (lease, snapshot) => {
    if (!live(lease)) return
    const ready = snapshot?.state === 'ready' && !lease.closing
    if (!ready) { lease.screenPending = false; lease.screenOperation++; lease.reminderBusy = false }
    update(lease, { snapshot: { ...snapshot, microphoneEnabled: ready && snapshot.microphoneEnabled === true,
      screenEnabled: ready && snapshot.screenEnabled === true, screenBusy: ready && snapshot.screenBusy === true,
      visualRemindersEnabled: ready && snapshot.visualRemindersEnabled === true },
    ...(!ready ? { screenPending: false, reminderBusy: false } : {}) })
  }
  const connect = (fresh = false) => {
    const lease = selectedLease()
    if (!live(lease) || lease.busy || (lease.closing && !fresh) || lease.status?.readOnly || !lease.status?.available || !lease.status?.configured || !lease.status.config) return
    if (fresh) {
      stopSharing(lease)
      mute(lease)
      safely(() => lease.controller?.disconnect())
      lease.controller = null
      lease.closing = false
    }
    lease.busy = true
    const operation = ++lease.operation
    update(lease, { busy: true, attempted: true, error: false })
    void Promise.resolve().then(async () => {
      const status = await actions.prepareMossLive(sessionId)
      if (!live(lease) || operation !== lease.operation) return
      if (!status?.available || !status.configured || status.readOnly || !status.config) throw new Error('Realtime voice unavailable')
      const configKey = JSON.stringify(status.config)
      if (lease.controller && lease.configKey !== configKey) {
        stopSharing(lease)
        mute(lease)
        safely(() => lease.controller.disconnect())
        lease.controller = null
      }
      lease.status = status
      lease.configKey = configKey
      update(lease, { status })
      if (lease.owner) {
        await lease.owner.selectBot(sessionId, lease.status.config)
        lease.controller = await lease.owner.controller(lease.status.config, {
          onError: () => failure(lease), onScreenError: () => update(lease, { screenError: true }),
        })
        lease.surface = lease.owner.attachSurface()
      } else if (!lease.controller) {
        const controller = await actions.createMossLive(lease.status.config, {
          onState: snapshot => publish(lease, snapshot),
          onError: () => failure(lease),
          onScreenError: () => update(lease, { screenError: true }),
        })
        if (!live(lease) || operation !== lease.operation) { safely(() => controller?.disconnect()); return }
        lease.controller = controller
      }
      const resume = Boolean(lease.controller.snapshot().sessionId)
      await lease.controller.open({ resume })
      if (live(lease) && operation === lease.operation) publish(lease, lease.controller.snapshot())
    }).catch(() => failure(lease)).finally(() => {
      if (!live(lease) || operation !== lease.operation) return
      lease.busy = false
      update(lease, { busy: false })
    })
  }
  const toggleMicrophone = () => {
    const lease = selectedLease()
    if (!live(lease) || lease.busy || lease.micBusy || lease.closing || lease.controller?.snapshot().state !== 'ready') return
    const enabled = lease.controller.snapshot().microphoneEnabled !== true
    lease.micBusy = true
    update(lease, { micBusy: true })
    try {
      void Promise.resolve(lease.controller.microphone(enabled)).then(() => {
        if (live(lease) && !lease.closing) publish(lease, lease.controller.snapshot())
      }, () => failure(lease)).finally(() => {
        if (!live(lease)) return
        lease.micBusy = false
        update(lease, { micBusy: false })
      })
    } catch { lease.micBusy = false; update(lease, { micBusy: false, error: true }) }
  }
  const toggleScreen = () => {
    const lease = selectedLease()
    if (!live(lease) || lease.busy || lease.closing || lease.controller?.snapshot().state !== 'ready' || typeof lease.controller.screen !== 'function') return
    const stopping = lease.screenPending || lease.controller.snapshot().screenBusy || lease.controller.snapshot().screenEnabled
    const operation = ++lease.screenOperation
    lease.screenPending = !stopping
    update(lease, { screenPending: !stopping, screenError: false })
    try {
      // Keep the native picker request inside this explicit click stack.
      const request = lease.controller.screen(!stopping)
      void Promise.resolve(request).then(() => {
        if (live(lease) && operation === lease.screenOperation) publish(lease, lease.controller.snapshot())
      }, () => {
        if (live(lease) && operation === lease.screenOperation) update(lease, { screenError: true })
      }).finally(() => {
        if (!live(lease) || operation !== lease.screenOperation) return
        lease.screenPending = false
        update(lease, { screenPending: false })
      })
    } catch { lease.screenPending = false; update(lease, { screenPending: false, screenError: true }) }
  }
  const toggleReminders = () => {
    const lease = selectedLease()
    if (!live(lease) || lease.busy || lease.reminderBusy || lease.closing || lease.controller?.snapshot().state !== 'ready'
      || typeof lease.controller.visualReminders !== 'function') return
    const enabled = lease.controller.snapshot().visualRemindersEnabled !== true
    lease.reminderBusy = true
    update(lease, { reminderBusy: true, reminderError: false })
    try {
      void Promise.resolve(lease.controller.visualReminders(enabled)).then(applied => {
        if (!live(lease)) return
        publish(lease, lease.controller.snapshot())
        if (applied !== enabled) update(lease, { reminderError: true })
      }, () => update(lease, { reminderError: true })).finally(() => {
        if (!live(lease)) return
        lease.reminderBusy = false
        update(lease, { reminderBusy: false })
      })
    } catch { lease.reminderBusy = false; update(lease, { reminderBusy: false, reminderError: true }) }
  }
  const send = event => {
    event.preventDefault()
    const lease = selectedLease()
    if (!live(lease) || lease.busy || lease.closing || lease.controller?.snapshot().state !== 'ready' || !lease.draft.trim()) return
    try {
      const message = { id: globalThis.crypto.randomUUID(), text: lease.draft.trim() }
      const result = lease.controller.sendText(message)
      lease.draft = ''
      update(lease, { draft: '' })
      void Promise.resolve(result).catch(() => failure(lease))
    } catch { failure(lease) }
  }
  const stopAnswer = () => {
    const lease = selectedLease()
    if (!live(lease) || lease.busy || lease.closing || lease.controller?.snapshot().state !== 'ready') return
    try { void Promise.resolve(lease.controller.stopAnswer()).catch(() => failure(lease)) } catch { failure(lease) }
  }
  const hangup = () => {
    const lease = selectedLease()
    if (!live(lease) || lease.busy || lease.closing || lease.controller?.snapshot().state !== 'ready') return
    lease.closing = true
    lease.operation++
    stopSharing(lease)
    mute(lease)
    update(lease, { snapshot: { ...lease.controller.snapshot(), state: 'closing', microphoneEnabled: false } })
    try {
      void Promise.resolve(lease.controller.end()).then(() => {
        if (!live(lease)) return
        update(lease, { snapshot: { ...lease.controller.snapshot(), state: 'closed', microphoneEnabled: false } })
        if (embedded) actions.closeVoice?.()
      }, () => failure(lease))
    } catch { failure(lease) }
  }

  const view = model.sessionId === sessionId ? model : empty(sessionId)
  const snapshot = view.snapshot
  const ready = live(owner.current) && !view.busy && snapshot.state === 'ready' && !owner.current.closing
  const enabled = ready && snapshot.microphoneEnabled === true
  const sharing = ready && snapshot.screenEnabled === true
  const screenPending = ready && (view.screenPending || snapshot.screenBusy)
  const reminders = ready && snapshot.visualRemindersEnabled === true
  const canConnect = !view.busy && !ready && !['closing', 'closed'].includes(snapshot.state) && !view.status?.readOnly && view.status?.available === true && view.status.configured === true && Boolean(view.status.config)
  const canStartFresh = !view.busy && view.attempted && !ready && ['disconnected', 'failed', 'closed'].includes(snapshot.state)
    && !view.status?.readOnly && view.status?.available === true && view.status.configured === true
  const status = view.busy ? t('Connecting…') : !view.status ? t('Loading…') : !view.status.available ? t('Realtime voice is unavailable') : view.status.readOnly ? t('This session is read-only') : !view.status.configured ? t('Set up MOSS-Live credentials to connect') : t(STATES[snapshot.state] ?? 'Connecting…')
  const displayMode = ['moss-live', 'moss-live-floating', 'moss-live-immersive'].includes(mode) ? mode : 'moss-live'
  const setMode = next => actions.setMossLiveMode?.(next)
  return h('div', { className: embedded ? 'bt-moss-live-side' : `bt-pane bt-voice-pane bt-moss-live-${displayMode.slice('moss-live'.length).replace('-', '') || 'inline'}`, 'data-moss-live': true, 'data-moss-live-mode': displayMode, style: { ...(embedded ? {} : { left: paneLeft }), ...(view.status?.theme ? { '--bt-moss-color': inkFill(view.status.theme) } : {}) } },
    h(Dialog, { variant: embedded ? 'inline' : 'stage', label: t('Realtime voice with {name}', { name }), onClose: close, registerEscape: false, dismiss: 'none', className: embedded ? 'bt-moss-live-side-stage' : 'bt-voice-stage', dataAttrs: { 'data-phase': enabled ? 'listening' : 'paused', 'data-mode': displayMode, ...(collapsed ? { role: 'button', tabIndex: 0, 'aria-label': t('Reopen MOSS-Live sidebar'), onClick: expand, onKeyDown: event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); expand() } } } : {}) } },
      h('div', { className: 'bt-voice-orb' },
        h('span', { className: 'bt-voice-ring', 'aria-hidden': true }),
        h('span', { className: 'bt-voice-ring bt-voice-ring-2', 'aria-hidden': true }),
        bot ? h(BotMark, { bot, size: 112, state: 'idle', live: true, gaze: enabled }) : null),
      h('div', { className: 'bt-voice-name' }, h(SelectMenu, { label: t('Speaking Bot'), value: sessionId,
        options: Object.entries(roster.byId).filter(([, value]) => value?.id && !value.roomId).map(([id, value]) => ({ value: id, label: value.name ?? t('Bot') })), onChange: switchBot })),
      h('div', { className: 'bt-voice-status', role: 'status' }, status),
      h('div', { className: 'bt-moss-live-modes', role: 'group', 'aria-label': t('Voice interface') },
        [['moss-live', 'Chat'], ['moss-live-floating', 'Floating'], ['moss-live-immersive', 'Immersive']].map(([value, label]) =>
          h('button', { key: value, type: 'button', className: 'bt-soft', 'aria-pressed': displayMode === value, onClick: () => setMode(value) }, t(label))),
      ),
      h('p', { className: 'bt-note' }, t('Tasks continue in DS Bot and their status appears here.')),
      (snapshot.tasks ?? []).length ? h('div', { className: 'bt-moss-live-tasks', 'aria-label': t('Task status'), role: 'status' },
        snapshot.tasks.map(task => h('div', { className: 'bt-moss-live-task', key: task.delegationId },
          h('strong', null, t('Task')), ': ', task.text || task.status, task.status === 'waiting_human' ? ` · ${t('Approve or answer in DS Bot')}` : '',
          Array.isArray(task.deliverables) && task.deliverables.length ? h('div', { className: 'bt-moss-live-deliverables' },
            task.deliverables.map((file, index) => h('div', { key: file.fileRef ?? index }, `${t('Presented')}: ${file.name || t('File')}`))) : null)))
        : null,
      view.transcriptVisible ? h('div', { ref: transcript, className: 'bt-list', 'aria-label': t('Call transcript'), role: 'log', 'aria-live': 'polite' },
        (snapshot.transcripts ?? []).filter(row => ['user', 'assistant'].includes(row.role) && typeof row.text === 'string' && row.text).map((row, index) =>
          h('div', { className: 'bt-moss-live-line', key: row.id ?? index },
            h('strong', null, row.role === 'user' ? t('You') : name), ': ', row.text, row.interrupted ? ` (${t('Interrupted')})` : ''))) : null,
      view.error ? h('div', { className: 'bt-voice-note', role: 'status' }, t('Realtime voice is unavailable')) : null,
      sharing ? h('div', { className: 'bt-note', role: 'status' }, t('Screen shared with MOSS · No system audio')) : null,
      view.screenError || snapshot.screenError ? h('div', { className: 'bt-voice-note', role: 'status' }, t('Screen sharing is unavailable. Voice can continue.')) : null,
      view.reminderError ? h('div', { className: 'bt-voice-note', role: 'status' }, t('Could not change visual reminders')) : null,
      h('div', { className: 'bt-set-actions' },
        h('button', { type: 'button', className: 'bt-soft', disabled: !canConnect, onClick: () => connect() }, t(view.attempted ? 'Reconnect' : 'Connect')),
        canStartFresh ? h('button', { type: 'button', className: 'bt-soft', onClick: () => connect(true) }, t('Start new call')) : null,
        h('button', { type: 'button', className: 'bt-soft', 'aria-expanded': view.transcriptVisible, onClick: () => {
          const lease = selectedLease()
          if (live(lease)) setModel(value => ({ ...value, transcriptVisible: !value.transcriptVisible }))
        } }, t(view.transcriptVisible ? 'Hide transcript' : 'Show transcript'))),
      h('form', { onSubmit: send },
        h('input', { type: 'text', className: 'bt-input', 'aria-label': t('Message for this call'), placeholder: t('Message for this call'), maxLength: 8000, value: view.draft, disabled: !ready, onChange: event => {
          const lease = selectedLease()
          if (!live(lease)) return
          lease.draft = event.target.value
          update(lease, { draft: lease.draft })
        } }),
        h('button', { type: 'submit', className: 'bt-soft', disabled: !ready || !view.draft.trim() }, t('Send')))),
    h('div', { className: 'bt-voice-bar' },
      h('button', { type: 'button', className: 'bt-soft', 'aria-label': t(enabled ? 'Turn microphone off' : 'Turn microphone on'), 'aria-pressed': enabled, disabled: !ready || view.micBusy, onClick: toggleMicrophone }, t(enabled ? 'Microphone on' : 'Microphone off')),
      h('button', { type: 'button', className: 'bt-soft', 'aria-label': t(sharing || screenPending ? 'Stop sharing' : 'Share screen'), 'aria-pressed': sharing,
        title: t('Choose a screen or window to upload to MOSS. System audio is not shared.'), disabled: !ready, onClick: toggleScreen }, t(sharing || screenPending ? 'Stop sharing' : 'Share screen')),
      h('button', { type: 'button', className: 'bt-soft', 'aria-label': t(reminders ? 'Visual reminders on' : 'Visual reminders off'), 'aria-pressed': reminders,
        title: t('Allow proactive visual reminders only while screen sharing is on.'), disabled: !ready || view.reminderBusy || typeof owner.current?.controller?.visualReminders !== 'function', onClick: toggleReminders }, t(reminders ? 'Visual reminders on' : 'Visual reminders off')),
      h('button', { type: 'button', className: 'bt-soft', disabled: !ready, onClick: stopAnswer }, t('Stop answer')),
      h('button', { type: 'button', className: 'bt-soft', disabled: !ready, onClick: hangup }, t('Hang up')),
      h('button', { type: 'button', className: 'bt-soft', 'aria-label': t('Close realtime voice'), onClick: close }, t('Close'))))
}

export function MossLiveSideApp({ sessionId, roster, actions, collapsed = false }) {
  return h(MossLiveMode, { sessionId, roster, actions, embedded: true, collapsed, mode: 'moss-live' })
}
