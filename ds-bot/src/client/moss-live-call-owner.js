// Keeps one authenticated realtime controller alive while surfaces mount/unmount.
// It owns no network or device capability itself; the injected factory does.
export function createMossLiveCallOwner({ createController, canUseBot = () => true } = {}) {
  if (typeof createController !== 'function') throw new TypeError('Realtime controller factory required')
  const listeners = new Set()
  let botId = null, configKey = '', controller = null, snapshot = { state: 'disconnected' }, disposed = false
  const publish = next => { snapshot = next ?? snapshot; for (const listener of listeners) { try { listener(snapshot) } catch {} } }
  const disconnect = () => { try { return Promise.resolve(controller?.disconnect()) } catch { return Promise.resolve() } }
  const selectBot = async (nextBotId, nextConfig) => {
    if (disposed || !canUseBot(nextBotId)) return false
    const key = JSON.stringify(nextConfig ?? {})
    if (botId === nextBotId && configKey === key) return true
    await disconnect()
    controller = null; snapshot = { state: 'disconnected' }; botId = nextBotId; configKey = key
    return true
  }
  const ensure = async (nextConfig, nextCallbacks = {}) => {
    if (disposed || botId === null) throw new Error('No realtime Bot selected')
    const key = JSON.stringify(nextConfig ?? {})
    if (!controller || configKey !== key) {
      await disconnect()
      const created = await createController(nextConfig, { ...nextCallbacks, onState: publish })
      if (disposed) { await created?.disconnect?.(); throw new Error('Realtime owner disposed') }
      controller = created
      configKey = key
      snapshot = controller?.snapshot?.() ?? { state: 'disconnected' }
    }
    return controller
  }
  return {
    getSnapshot: () => snapshot,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    async selectBot(nextBotId, nextConfig) { return selectBot(nextBotId, nextConfig) },
    async controller(nextConfig, nextCallbacks) { return ensure(nextConfig, nextCallbacks) },
    attachSurface() { return { snapshot: () => snapshot, subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener) },
      controller: () => controller, detach() {} } },
    async disconnect() { await disconnect(); controller = null; snapshot = { state: 'disconnected' }; publish(snapshot) },
    async dispose() { disposed = true; await disconnect(); controller = null; listeners.clear() },
  }
}
