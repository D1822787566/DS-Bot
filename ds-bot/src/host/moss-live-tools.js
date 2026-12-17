const schema = properties => ({ type: 'object', properties, additionalProperties: false })
export const MOSS_LIVE_TOOLS = Object.freeze([
  { type: 'function', name: 'dsbot_read_memory', description: 'Read this Bot’s effective DS Bot memory. Use before claiming a saved preference or previous learning progress. Empty results mean no match, not proof that nothing happened.',
    parameters: schema({ query: { type: 'string', maxLength: 120 } }), execution_mode: 'sync', read_only: true },
  { type: 'function', name: 'dsbot_read_chat', description: 'Search this Bot’s trusted voice history or read around a returned voice anchor. User words are evidence; assistant speech is context, not proof of user facts.',
    parameters: schema({ query: { type: 'string', maxLength: 160 }, around: { type: 'string', maxLength: 8192 }, offset: { type: 'integer', minimum: 0 } }), execution_mode: 'sync', read_only: true },
  { type: 'function', name: 'dsbot_record_learning_event', description: 'Save one user-stated learning event only after reading trusted voice history. Include the exact user row references; do not infer mastery from assistant speech. A correction supersedes the named prior event.',
    parameters: schema({ event_id: { type: 'string', maxLength: 256 }, topic: { type: 'string', maxLength: 160 }, kind: { type: 'string', enum: ['progress', 'plan'] }, text: { type: 'string', maxLength: 2000 }, occurred_at: { type: 'integer', minimum: 0 }, evidence: { type: 'array', maxItems: 16, items: schema({ call_id: { type: 'string', maxLength: 256 }, row_id: { type: 'string', maxLength: 256 }, version: { type: 'integer', minimum: 1 } }) }, supersedes: { type: 'string', maxLength: 256 } }), execution_mode: 'sync', read_only: false },
  { type: 'function', name: 'dsbot_forget_learning_event', description: 'Forget one learning event and its derived progress while retaining the original voice chat. Tell the user this exact scope after the operation.',
    parameters: schema({ event_id: { type: 'string', maxLength: 256 } }), execution_mode: 'sync', read_only: false },
])

export function createMossLiveTools({ rt, botId, valid, send, maxCalls = 128, maxConcurrent = 4, state = new Map() }) {
  const calls = state
  let closed = false, running = 0
  const current = () => !closed && valid()
  const write = value => current() && send(value)
  const argumentsOf = (name, raw) => {
    const args = JSON.parse(raw)
    const keys = name === 'dsbot_read_memory' ? ['query'] : name === 'dsbot_read_chat' ? ['query', 'around', 'offset']
      : name === 'dsbot_forget_learning_event' ? ['event_id'] : ['event_id', 'topic', 'kind', 'text', 'occurred_at', 'evidence', 'supersedes']
    if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).some(key => !keys.includes(key))
      || (args.query !== undefined && (typeof args.query !== 'string' || args.query.length > (name === 'dsbot_read_memory' ? 120 : 160)))
      || (args.around !== undefined && (typeof args.around !== 'string' || args.around.length > 8192))
      || (args.offset !== undefined && (!Number.isSafeInteger(args.offset) || args.offset < 0))
      || (['event_id', 'topic', 'text', 'supersedes'].some(key => args[key] !== undefined && (typeof args[key] !== 'string' || args[key].length > (key === 'text' ? 2000 : key === 'topic' ? 160 : 256))))
      || (args.kind !== undefined && !['progress', 'plan'].includes(args.kind))
      || (args.occurred_at !== undefined && (!Number.isSafeInteger(args.occurred_at) || args.occurred_at < 0))
      || (args.evidence !== undefined && (!Array.isArray(args.evidence) || args.evidence.length < 1 || args.evidence.length > 16
        || args.evidence.some(item => !item || typeof item !== 'object' || Object.keys(item).some(key => !['call_id', 'row_id', 'version'].includes(key))
          || typeof item.call_id !== 'string' || item.call_id.length > 256 || typeof item.row_id !== 'string' || item.row_id.length > 256
          || !Number.isSafeInteger(item.version) || item.version < 1)))) throw new Error('Invalid arguments')
    return args
  }
  const execute = data => {
    if (!current() || typeof data.call_id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(data.call_id)
      || !MOSS_LIVE_TOOLS.some(tool => tool.name === data.name) || typeof data.arguments !== 'string' || data.arguments.length > 16_000) return false
    const signature = JSON.stringify([data.name, data.arguments])
    const existing = calls.get(data.call_id)
    if (existing) return existing.signature === signature
    if (calls.size >= maxCalls || running >= maxConcurrent) return false
    const call = { signature, phase: 'running' }
    calls.set(data.call_id, call); running++
    void Promise.resolve().then(async () => {
      let args
      try { args = argumentsOf(data.name, data.arguments) } catch { return { error: 'invalid_arguments' } }
      if (!current()) return undefined
      if (data.name === 'dsbot_read_memory') {
        if (typeof rt.mossLiveReadMemory !== 'function') return { error: 'memory_unavailable' }
        const result = await rt.mossLiveReadMemory(botId, { ...args, limit: 20, budget: 4000 })
        return { memory: result?.text ?? result?.entries?.map(entry => entry.text).join('\n') ?? '', truncated: result?.truncated === true }
      }
      if (data.name === 'dsbot_record_learning_event') {
        if (typeof rt.recordMossLiveLearningEvent !== 'function') return { error: 'learning_unavailable' }
        const result = await rt.recordMossLiveLearningEvent(botId, { eventId: args.event_id, topic: args.topic, kind: args.kind, text: args.text,
          occurredAt: args.occurred_at, supersedes: args.supersedes, callId: args.evidence?.[0]?.call_id, rowId: args.evidence?.[0]?.row_id,
          version: args.evidence?.[0]?.version, evidence: args.evidence?.map(item => ({ callId: item.call_id, rowId: item.row_id, version: item.version })) })
        return { saved: true, event_id: result.eventId, topic: result.topic, kind: result.kind }
      }
      if (data.name === 'dsbot_forget_learning_event') {
        if (typeof rt.forgetMossLiveLearning !== 'function') return { error: 'learning_unavailable' }
        const result = await rt.forgetMossLiveLearning(botId, args.event_id)
        return typeof result === 'object' ? result : { forgotten: result === true, chat_retained: true,
          notice: 'The learning event and its derived progress were forgotten; the original voice chat remains.' }
      }
      if (typeof rt.mossLiveChatQuery !== 'function') return { error: 'history_unavailable' }
      const found = await rt.mossLiveChatQuery(botId, { ...args, limit: 8 })
      return { lines: found.lines, unavailable: found.unavailable === true, exact: found.exact }
    }).catch(() => ({ error: 'unavailable' })).then(result => {
      if (!current() || result === undefined) return
      let output
      try { output = JSON.stringify(result) } catch { output = '{"error":"unavailable"}' }
      if (typeof output !== 'string' || Buffer.byteLength(output) > 16_000) output = '{"error":"result_too_large"}'
      call.phase = 'echo'
      write({ action: 'conversation.item.create', item: { type: 'function_call_output', call_id: data.call_id, output } })
    }).finally(() => { running-- })
    return true
  }
  return {
    receive(message) {
      if (!current()) return false
      if (message.action === 'response.function_call_arguments.done') return execute(message.data ?? {})
      if (message.action === 'response.done') {
        for (const call of message.data?.response?.output ?? []) if (call.type === 'function_call' && !execute(call)) return false
      }
      if (message.action === 'conversation.item.created') {
        const item = message.data?.item
        const call = item?.type === 'function_call_output' ? calls.get(item.call_id) : undefined
        if (call?.phase === 'echo') {
          call.phase = 'continued'
          write({ action: 'response.create', event_id: `tool-${item.call_id}`, response: { call_ids: [item.call_id] } })
        }
      }
      return true
    },
    close() { closed = true },
  }
}
