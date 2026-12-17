import { createServer } from 'node:http'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const PLUGIN = fileURLToPath(new URL('..', import.meta.url))
let bundled
export const bundleMossLivePreview = () => bundled ??= build({
  stdin: { resolveDir: PLUGIN, contents: `
    import { createElement as h } from 'react'
    import { createRoot } from 'react-dom/client'
    import { MossLiveMode } from './src/client/moss-live-view.js'
    import { SHELL_CSS, botOwnCss } from './src/client/styles.js'
    import { DIALOG_CSS } from './src/client/ui/dialog.js'
    import { CONTROLS_CSS } from './src/client/ui/controls.js'
    import { LAYER_CSS } from './src/client/ui/layers.js'

    const parameters = new URLSearchParams(location.search)
    const scenario = parameters.get('scenario') ?? 'normal'
    const calls = [], denied = [], controllers = []
    const blocked = name => { denied.push(name); throw new Error('Devices and external services are disabled in this mock preview') }
    for (const name of ['AudioContext', 'webkitAudioContext', 'AudioWorkletNode', 'MediaRecorder', 'WebSocket', 'Worker']) window[name] = class { constructor() { blocked(name) } }
    window.fetch = () => blocked('fetch')
    const devices = navigator.mediaDevices ?? {}
    for (const name of ['getUserMedia', 'getDisplayMedia']) Object.defineProperty(devices, name, { configurable: true, value: () => blocked(name) })
    if (!navigator.mediaDevices) Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: devices })
    const style = document.createElement('style')
    style.textContent = botOwnCss(SHELL_CSS + DIALOG_CSS + CONTROLS_CSS + LAYER_CSS) + 'html,body,#root{margin:0;width:100%;height:100%}body{background:var(--bt-main);font-family:var(--bt-font)}'
    document.head.append(style)
    if (parameters.get('dark') === '1') document.body.setAttribute('data-ds-dark-theme', '')
    document.body.dataset.btEffects = 'off'
    const config = { botId: 'bot', voiceId: 'mock-voice', persona: {}, instructions: '', replyLanguage: 'en' }
    const status = { available: scenario !== 'unavailable', configured: scenario !== 'no-key', readOnly: scenario === 'readonly', config }
    let resolveStatus, resolveOpen, resolveEnd
    const statusWait = new Promise(resolve => { resolveStatus = resolve })
    const openWait = new Promise(resolve => { resolveOpen = resolve })
    const endWait = new Promise(resolve => { resolveEnd = resolve })
    let sessionId = 'chat', closed = false
    const roster = { byId: { chat: { id: 'bot', name: parameters.get('longName') ? 'Mathematics tutor — long multilingual 教师名称'.repeat(3) : 'Mathematics tutor', color: 'violet', avatar: { shape: 'star' } }, other: { id: 'other', name: 'Language tutor', color: 'green', avatar: { shape: 'moon' } } } }
    const actions = {
      mossLiveStatus: async id => { calls.push(['status', id]); return scenario === 'loading' ? statusWait : status },
      prepareMossLive: async id => { calls.push(['prepare', id]); return status },
      createMossLive: (_config, callbacks) => {
        calls.push(['factory'])
        let snapshot = { state: 'disconnected', sessionId: null, microphoneEnabled: false, screenEnabled: false, visualRemindersEnabled: false, transcripts: [] }
        const controller = {
          snapshot: () => snapshot,
          publish(patch) { snapshot = { ...snapshot, ...patch }; callbacks.onState(snapshot) },
          async open(options) { calls.push(['open', options]); await openWait; controller.publish({ state: 'ready', sessionId: 'mock-session', microphoneEnabled: false }) },
          async microphone(enabled) { calls.push(['mic', enabled]); controller.publish({ microphoneEnabled: enabled }); return enabled },
          async screen(enabled) { calls.push(['screen', enabled]); controller.publish({ screenEnabled: enabled, screenBusy: false }); return enabled },
          async visualReminders(enabled) { calls.push(['reminders', enabled]); controller.publish({ visualRemindersEnabled: enabled }); return enabled },
          sendText(message) { calls.push(['text', message]); controller.publish({ transcripts: [...snapshot.transcripts, { id: message.id, role: 'user', text: message.text }] }) },
          stopAnswer() { calls.push(['stop']) },
          async end() { calls.push(['end']); await endWait; controller.publish({ state: 'closed', microphoneEnabled: false }) },
          disconnect() { calls.push(['disconnect']); controller.publish({ state: 'disconnected', microphoneEnabled: false }) },
        }
        controllers.push(controller)
        return controller
      },
      closeVoice() { calls.push(['close']); closed = true; render() },
      openMossLive(id) { calls.push(['switch', id]); sessionId = id; render() },
      send() { blocked('original-chat-send') },
    }
    const root = createRoot(document.getElementById('root'))
    const render = () => root.render(closed ? h('p', null, 'Mock call preview closed') : h(MossLiveMode, { key: sessionId, sessionId, paneLeft: 0, roster, actions }))
    window.__mossPreview = {
      calls, denied, controllers,
      resolveStatus: () => resolveStatus(status), resolveOpen, resolveEnd,
      publish: patch => controllers.at(-1)?.publish(patch),
      switchBot() { sessionId = sessionId === 'chat' ? 'other' : 'chat'; render() },
      longTranscript() { controllers.at(-1)?.publish({ transcripts: Array.from({ length: 18 }, (_, i) => ({ id: 'line-' + i, role: i % 2 ? 'assistant' : 'user', text: (i % 2 ? 'Heard response. ' : 'A long question with CJK 混合文字。').repeat(50) + (i === 17 ? ' FINAL_VISIBLE_WORDS' : ''), generatedText: 'UNPLAYED_PRIVATE_TEXT' })) }) },
    }
    render()
  ` }, bundle: true, format: 'iife', platform: 'browser', write: false, logLevel: 'silent',
}).then(result => result.outputFiles[0].text)

export async function startMossLivePreview({ port = 0 } = {}) {
  const code = await bundleMossLivePreview()
  const requests = []
  const server = createServer((request, response) => {
    requests.push(request.url)
    response.setHeader('cache-control', 'no-store')
    response.setHeader('content-security-policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'none'; media-src 'none'; img-src 'self' data:; worker-src 'none'")
    if (request.url === '/fixture.js') { response.setHeader('content-type', 'application/javascript'); response.end(code); return }
    if (new URL(request.url, 'http://127.0.0.1').pathname !== '/') { response.writeHead(404); response.end(); return }
    response.setHeader('content-type', 'text/html; charset=utf-8')
    response.end('<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>MOSS-Live mock-only visual preview</title></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>')
  })
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve) })
  return { origin: `http://127.0.0.1:${server.address().port}`, requests, close: () => new Promise((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections() }) }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const preview = await startMossLivePreview({ port: Number(process.env.PORT ?? 0) })
  process.stdout.write(`Mock-only preview: ${preview.origin}\n`)
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { void preview.close() })
}
