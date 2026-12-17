import { readFile, stat } from 'node:fs/promises'

export const MOSS_LIVE_WORKLET_ROUTE = '/api/bot/moss-live-capture-worklet.js'
export const MOSS_LIVE_WORKLET_FILE = new URL('../../assets/moss-live-capture-worklet.js', import.meta.url)

export function createMossLiveWorkletRoute(file = MOSS_LIVE_WORKLET_FILE) {
  return { path: MOSS_LIVE_WORKLET_ROUTE, methods: ['GET'], requestBody: 'buffered', fetch: async request => {
    let info
    try { info = await stat(file) } catch { return new Response('Not found', { status: 404 }) }
    const etag = `"${info.size.toString(36)}-${Math.trunc(info.mtimeMs).toString(36)}"`
    const headers = { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff', etag }
    if (request.headers.get('if-none-match') === etag) return new Response(null, { status: 304, headers })
    return new Response(await readFile(file), { headers })
  } }
}

export function install(rt) {
  rt.ctx.effect(() => rt.ctx.connection.fetch.register(createMossLiveWorkletRoute()), 'ds-bot: realtime capture asset')
}
