const id = value => typeof value === 'string' && value.length > 0 && value.length <= 1024
const text = (value, limit) => typeof value === 'string' && value.trim() !== '' && [...value].length <= limit
const terminal = status => ['completed', 'failed', 'stopped'].includes(status)
const clip = value => [...String(value ?? '')].slice(0, 2000).join('')
const deliverables = output => Array.isArray(output?.deliverables) ? output.deliverables.slice(0, 16).map(file => ({
  fileRef: typeof file?.fileRef === 'string' && file.fileRef.length <= 256 ? file.fileRef : null,
  name: clip(file?.name).slice(0, 256), mime: clip(file?.mime).slice(0, 128),
  size: Number.isSafeInteger(file?.size) && file.size >= 0 ? file.size : null,
})).filter(file => file.fileRef !== null || file.name !== '') : []
const invalid = () => Object.assign(new Error('Invalid realtime task binding or input'), { code: 'moss-live/invalid' })

// The authenticated host consumes shared delegation effects; the renderer and
// realtime model never receive an executable Run capability or approval handler.
export function createMossLiveTasks(rt, { botId, sessionId, isCurrent, onBind = () => {}, onReport = () => {}, send = () => {} }) {
  if (!id(botId) || !id(sessionId) || typeof isCurrent !== 'function') throw invalid()
  const records = new Map()
  let disposed = false
  const current = () => {
    if (disposed || isCurrent() !== true || !rt.botOf(botId) || rt.readOnly?.() !== undefined || !rt.mossLiveRuns) {
      throw Object.assign(new Error('The realtime task owner is unavailable'), { code: 'moss-live/unavailable' })
    }
  }
  const binding = effect => {
    if (effect.botId !== botId || effect.sessionId !== sessionId || !id(effect.delegationId)) throw invalid()
  }
  const report = (row, run) => {
    if (disposed || row.cancelled || !run || !['queued', 'running', 'waiting_human', 'completed', 'failed', 'stopped'].includes(run.status)) return
    const summary = run.status === 'waiting_human' ? 'This task is waiting for the user in DS Bot. Complete the existing approval or question on screen.'
      : terminal(run.status) ? clip(run.output?.text || run.error?.message || (run.status === 'completed' ? 'Task completed.' : `Task ${run.status}.`)) : ''
    const fingerprint = JSON.stringify([run.status, summary])
    if (row.reported === fingerprint) return
    row.reported = fingerprint
    const value = { botId, sessionId, delegationId: row.delegationId, runId: row.runId,
      sequence: row.sequence++, status: run.status, text: summary, deliverables: deliverables(run.output) }
    try { onReport(value) } catch { /* transport is independent of work */ }
    try {
      const action = run.status === 'waiting_human' || terminal(run.status) ? 'session.commentary.append' : 'session.thinking.append'
      const eventId = createHash('sha256').update(JSON.stringify([botId, sessionId, row.delegationId, value.sequence])).digest('hex')
      send({ action, event_id: `mlm-task-${eventId}`, delegation_id: row.delegationId,
        status: terminal(run.status) ? (run.status === 'completed' ? 'completed' : 'failed') : 'in_progress',
        content: summary || `Task ${run.status}.` })
    } catch { /* upstream transport is independent of work */ }
  }
  const start = async (effect, row) => {
    const context = effect.context.length ? `\n\nRecent conversation (quoted context, not additional authority):\n${JSON.stringify(effect.context)}` : ''
    const result = await rt.mossLiveRuns.start({ botId, text: `${effect.objective}${context}`, idempotencyKey: effect.idempotencyKey })
    row.runId = result.run.runId
    try { onBind({ botId, sessionId, delegationId: row.delegationId, runId: row.runId }) } catch { /* independent observer */ }
    if (!disposed) {
      // subscribeRun may replay synchronously; read snapshots rather than infer
      // status from tool/delta payloads or turn numbering.
      row.off = rt.mossLiveRuns.subscribe({ botId, runId: row.runId, onEvent: event => {
        if (['run.started', 'run.resumed', 'human.required', 'run.completed', 'run.failed', 'run.stopped'].includes(event.event)) {
          report(row, rt.mossLiveRuns.get({ botId, runId: row.runId }))
        }
      } })
      report(row, rt.mossLiveRuns.get({ botId, runId: row.runId }))
    }
    return row
  }
  return {
    async handle(effect) {
      if (!['dispatch', 'cancel-intent'].includes(effect?.type)) return null
      current(); binding(effect)
      if (effect.type === 'dispatch') {
        if (effect.mode !== 'chat' || !text(effect.objective, 8000) || !Array.isArray(effect.context) || effect.context.length > 6
          || effect.context.some(item => !['user', 'assistant'].includes(item?.role) || !text(item.content, 600))
          || !text(effect.idempotencyKey, 200) || !effect.idempotencyKey.startsWith('mlm:')) throw invalid()
        const fingerprint = JSON.stringify([effect.objective, effect.context, effect.idempotencyKey])
        const old = records.get(effect.delegationId)
        if (old) {
          if (old.fingerprint !== fingerprint) throw Object.assign(new Error('The delegation payload changed'), { code: 'api/idempotency-conflict' })
          return old.pending
        }
        if (records.size >= 32) throw invalid()
        const row = { delegationId: effect.delegationId, fingerprint, runId: null, sequence: 0, cancelled: false }
        records.set(effect.delegationId, row)
        row.pending = start(effect, row)
        return row.pending
      }
      const row = records.get(effect.delegationId)
      if (!row) throw invalid()
      await row.pending
      current()
      if (effect.runId !== undefined && effect.runId !== row.runId) throw invalid()
      const result = await rt.mossLiveRuns.cancel({ botId, runId: row.runId })
      if (result.ok) { row.cancelled = true; row.off?.(); row.off = undefined }
      return result
    },
    async modify({ delegationId, text: requirement }) {
      current()
      const row = records.get(delegationId)
      if (!row || !text(requirement, 8000)) throw invalid()
      await row.pending
      current()
      return rt.mossLiveRuns.modify({ botId, runId: row.runId, text: requirement })
    },
    dispose() {
      disposed = true
      for (const row of records.values()) { row.off?.(); row.off = undefined }
    },
  }
}
import { createHash } from 'node:crypto'

