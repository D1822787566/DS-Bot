const MARKER = 'Realtime visual reminder policy:'
const ON = `${MARKER} only while screen sharing is explicitly enabled, you may proactively mention clear, relevant visual changes. Do not act on the computer, and never start or stop sharing.`
const OFF = `${MARKER} Do not proactively analyze or mention visual content; answer only when the user asks about the shared screen.`
const clamp = value => [...String(value ?? '')].slice(0, 16000).join('')
export const visualInstructions = (base, enabled) => {
  const source = String(base ?? '').replace(/\n?Realtime visual reminder policy:[\s\S]*$/u, '').replace(/\s+$/u, '')
  return clamp(`${source}${source ? '\n\n' : ''}${enabled ? ON : OFF}`)
}

export function createMossLiveVisualPolicy({ instructions, valid, send, local, onFailure = () => {}, setTimer = setTimeout, clearTimer = clearTimeout, timeoutMs = 10_000 } = {}) {
  let closed = false, pending = null, current = false
  const state = { get enabled() { return current } }
  const fail = () => { if (!pending) return; clearTimer(pending.timer); pending = null; onFailure(); local({ kind: 'screen-reminders', enabled: current, error: 'visual_reminders_unavailable' }) }
  state.client = message => {
    if (closed || !valid() || pending || message?.action !== 'screen.reminders' || typeof message.enabled !== 'boolean' || Object.keys(message).length !== 2 || message.enabled === current) return false
    const enabled = message.enabled
    if (!send({ action: 'session.update', session: { instructions: visualInstructions(instructions, enabled), wake_policy: { type: enabled ? 'speech_and_vision' : 'speech' } } })) return false
    pending = { enabled, timer: setTimer(fail, timeoutMs) }; pending.timer.unref?.()
    return true
  }
  state.server = message => {
    if (closed || !pending || message?.action !== 'session.updated') return false
    const next = pending; clearTimer(next.timer); pending = null
    if (message.data?.error !== '') { local({ kind: 'screen-reminders', enabled: current, error: 'visual_reminders_unavailable' }); return true }
    current = next.enabled; local({ kind: 'screen-reminders', enabled: current }); return true
  }
  state.close = () => { closed = true; if (pending) { clearTimer(pending.timer); pending = null } }
  return state
}
