import { createHash } from 'node:crypto'
import { MossLiveDelegations } from '../shared/moss-live/delegations.js'
import { createMossLiveTasks } from './moss-live-tasks.js'

const delegationActions = new Set(['session.delegation.created', 'session.delegation.cancelled'])
const acknowledgements = new Set(['session.commentary.appended', 'session.thinking.appended'])
const id = value => typeof value === 'string' && value.trim() === value && value.length > 0 && value.length <= 1024

// The execution resource outlives a socket. Only its current authenticated
// connection may dispatch or transmit; losing that connection never stops work.
export function createMossLiveTaskSession(rt, { botId, sessionId, isOwner }) {
  const delegations = new MossLiveDelegations({ botId, sessionId, epoch: 1 })
  const outbox = new Map(), cancelling = new Map(), cancelled = new Set()
  let connection = null, local = () => {}, disposed = false, tasks
  const owned = () => { try { return !disposed && isOwner() === true } catch { return false } }
  const current = () => { try { return owned() && connection?.isCurrent() === true } catch { return false } }
  const transmit = message => {
    if (!current()) return false
    try { return connection.send(message) !== false } catch { return false }
  }
  const queue = message => {
    if (!owned() || (message.delegation_id !== null && cancelled.has(message.delegation_id))) return
    if (outbox.size >= 128 && !outbox.has(message.event_id)) {
      const earlier = [...outbox].find(([, value]) => value.status === 'in_progress')
      if (!earlier) return
      outbox.delete(earlier[0])
    }
    outbox.set(message.event_id, message)
    transmit(message)
  }
  const notice = (delegationId, kind, content) => {
    const key = createHash('sha256').update(JSON.stringify([botId, sessionId, delegationId, kind])).digest('hex')
    const message = { action: 'session.commentary.append', event_id: `mlm-task-${key}`,
      delegation_id: null, status: 'in_progress', content }
    queue(message)
    try { local({ kind: 'task-update', task: { botId, sessionId, delegationId, status: kind, text: content, sequence: 0 } }) } catch { /* renderer feedback is best effort */ }
  }
  const consume = effect => {
    if (!owned()) return
    if (effect.type === 'cancel-intent') {
      if (cancelling.has(effect.delegationId)) return
      const state = { effect, pending: false }
      cancelling.set(effect.delegationId, state)
      cancel(state)
      return
    }
    void tasks.handle(effect).catch(() => {
      if (!owned() || cancelled.has(effect.delegationId)) return
      const key = createHash('sha256').update(JSON.stringify([botId, sessionId, effect.delegationId, 'dispatch-failed'])).digest('hex')
      queue({ action: 'session.commentary.append', event_id: `mlm-task-${key}`, delegation_id: effect.delegationId,
        status: 'failed', content: 'The task could not be confirmed. Check its state in DS Bot before trying again.' })
    })
  }
  const cancel = state => {
    if (!current() || state.pending) return
    state.pending = true
    void tasks.handle(state.effect).then(result => {
      if (!owned()) return
      if (result?.ok === true) {
        cancelling.delete(state.effect.delegationId)
        if (result.run?.status === 'stopped') notice(state.effect.delegationId, 'stopped', 'DS Bot confirmed that the requested task has stopped.')
        else if (['completed', 'failed'].includes(result.run?.status)) {
          notice(state.effect.delegationId, 'already-ended', 'The requested task had already ended. Cancellation did not stop running work.')
        } else notice(state.effect.delegationId, 'stop-unconfirmed', 'DS Bot cannot confirm that the requested task stopped. Check DS Bot on screen.')
      } else {
        cancelling.delete(state.effect.delegationId)
        notice(state.effect.delegationId, 'unsafe-stop', 'DS Bot could not safely stop the requested task. Its execution may still be active; check DS Bot on screen.')
      }
    }, () => {
      if (!owned()) return
      if (current()) {
        cancelling.delete(state.effect.delegationId)
        notice(state.effect.delegationId, 'stop-unconfirmed', 'DS Bot cannot confirm that the requested task stopped. Check DS Bot on screen.')
      }
    }).finally(() => {
      state.pending = false
      if (current() && cancelling.get(state.effect.delegationId) === state) queueMicrotask(() => cancel(state))
    })
  }
  tasks = createMossLiveTasks(rt, { botId, sessionId, isCurrent: current,
    onBind: reference => { for (const effect of delegations.bindRun(reference)) consume(effect) },
    onReport: report => {
      delegations.updateRun(report)
      try { local({ kind: 'task-update', task: report }) } catch { /* renderer feedback is best effort */ }
    }, send: queue,
  })
  return {
    botId, sessionId, isOwned: owned,
    attach(next) {
      if (!owned() || typeof next?.send !== 'function' || typeof next.isCurrent !== 'function') return false
      connection = next
      local = typeof next.local === 'function' ? next.local : () => {}
      for (const message of outbox.values()) if (message.delegation_id === null || !cancelled.has(message.delegation_id)) transmit(message)
      for (const state of cancelling.values()) cancel(state)
      return true
    },
    detach() { connection = null; local = () => {} },
    receive(message) {
      if (!current()) return false
      if (acknowledgements.has(message?.action)) {
        const eventId = message.data?.client_event_id
        const pending = outbox.get(eventId)
        if (pending && message.data.delegation_id !== undefined && message.data.delegation_id !== pending.delegation_id) return true
        if (pending && message.action === pending.action + 'ed') outbox.delete(eventId)
        return true
      }
      if (!delegationActions.has(message?.action)) return true
      if (message.action === 'session.delegation.cancelled' && id(message.data?.delegation_id)) {
        if (!cancelled.has(message.data.delegation_id) && cancelled.size >= 32) return false
        cancelled.add(message.data.delegation_id)
        for (const [key, item] of outbox) if (item.delegation_id === message.data.delegation_id) outbox.delete(key)
      }
      const effects = delegations.receive(1, message)
      const record = delegations.snapshot().find(row => row.delegationId === (message.data?.delegation_id ?? message.data?.delegation?.id))
      if (!record || record.conflict) return false
      for (const effect of effects) consume(effect)
      return true
    },
    dispose() { if (disposed) return; disposed = true; connection = null; tasks.dispose(); outbox.clear(); cancelling.clear() },
  }
}
