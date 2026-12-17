export function install(rt, { pauseMs = 8000, minRows = 12, minChars = 4096, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  if (![pauseMs, minRows, minChars].every(value => Number.isSafeInteger(value) && value > 0)) throw new TypeError('Invalid review thresholds')
  const pending = new Map()
  let stopped = false
  const cancel = state => { if (state.timer !== undefined) clearTimer(state.timer); state.timer = undefined }
  const review = (botId, reason) => {
    const state = pending.get(botId)
    if (state) { cancel(state); state.rows = 0; state.chars = 0; state.dirty = false }
    if (stopped) return Promise.resolve()
    return Promise.resolve().then(() => rt.scheduleMossLiveReview?.(botId, { reason })).catch(() => {
      rt.warn?.('ds-bot: realtime memory review deferred')
    })
  }
  const pause = (botId, state) => {
    cancel(state)
    if (!state.dirty || stopped) return
    state.timer = setTimer(() => { state.timer = undefined; void review(botId, 'pause') }, pauseMs)
    state.timer?.unref?.()
  }
  rt.noteMossLiveActivity = botId => { const state = pending.get(botId); if (state) pause(botId, state) }
  rt.finishMossLiveReview = botId => review(botId, 'end')
  rt.ctx.effect(() => {
    const off = rt.onMossLiveHistoryDurable(({ botId, seq }) => {
      if (stopped || typeof botId !== 'string' || !Number.isSafeInteger(seq) || seq < 1) return
      let state = pending.get(botId)
      if (!state) {
        if (pending.size >= 128) { const [key, old] = pending.entries().next().value; cancel(old); pending.delete(key) }
        state = { seq: 0, rows: 0, chars: 0, dirty: false }
        pending.set(botId, state)
      }
      if (seq <= state.seq) return
      const page = rt.mossLiveHistoryPage(botId, { afterSeq: state.seq, limit: minRows })
      for (const row of page.rows) if (row.stable && typeof row.text === 'string') { state.rows++; state.chars += row.text.length }
      state.seq = seq
      state.dirty = true
      if (page.more || state.rows >= minRows || state.chars >= minChars) void review(botId, 'stable')
      else pause(botId, state)
    })
    const catchup = typeof rt.load === 'function' && rt.state ? setTimer(() => {
      void Promise.resolve().then(() => rt.load()).then(async () => {
        for (const bot of Object.values(rt.state.bots ?? {})) {
          if (stopped) return
          await review(bot.id, 'pause')
        }
      }).catch(() => rt.warn?.('ds-bot: realtime memory catch-up deferred'))
    }, 10_000) : undefined
    catchup?.unref?.()
    return () => {
      stopped = true
      off?.()
      if (catchup !== undefined) clearTimer(catchup)
      for (const state of pending.values()) cancel(state)
      pending.clear()
    }
  }, 'ds-bot: realtime memory triggers')
}
