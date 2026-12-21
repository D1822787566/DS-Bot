import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { makeStatefulReact } from '../../ds-bot/test/stateful-react.js'

const root = fileURLToPath(new URL('../..', import.meta.url))
const bundles = await Promise.all(['team', 'overlays-lazy'].map(entry => build({
  stdin: { contents: `export * from './app/ui/src/${entry}.js'`, resolveDir: root },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  plugins: [{ name: 'desktop-moss-mocks', setup(bundler) {
    bundler.onResolve({ filter: /.*/ }, args => {
      const path = args.path.replaceAll('\\', '/')
      if (path.endsWith('/moss-live-controller.js')) return null
      if (args.kind === 'dynamic-import') return { path: 'dynamic', namespace: 'mock' }
      if (path.endsWith('/client/cells.js') || (path === './cells.js' && args.resolveDir.replaceAll('\\', '/').endsWith('/client'))) return { path: 'cells', namespace: 'mock' }
      if (path.endsWith('/client/api.js')) return { path: 'api', namespace: 'mock' }
      if (path === './api.js') return { path: args.resolveDir.replaceAll('\\', '/').endsWith('/app/ui/src') ? 'feed' : 'api', namespace: 'mock' }
      if (entry !== 'overlays-lazy') return null
      const stub = path.endsWith('/motion.js') ? 'motion' : path.endsWith('/overlay-boundary.js') ? 'boundary' : path.endsWith('/overlay-hooks.js') ? 'hooks' : path.endsWith('/ui/dialog.js') ? 'dialog' : path.endsWith('/ui/controls.js') ? 'controls' : path === './settings-entry-lazy.js' ? 'settings' : path === './retryable-lazy.js' ? 'lazy' : null
      return stub ? { path: stub, namespace: 'mock' } : null
    })
    bundler.onLoad({ filter: /.*/, namespace: 'mock' }, ({ path }) => ({ contents: {
      dynamic: 'export const placeholder = true',
      cells: 'export const workPhrase = () => ""',
      api: 'export const call = (...args) => globalThis.__testCall(...args)',
      feed: 'export const openFeed = () => () => {}',
      motion: 'export const reducedMotion = () => true; export const useLinger = value => [value, false]; export const SPRING_SHAPE = {}; export const spring = value => value',
      hooks: 'export const settingsOwnsKeyboard = () => true; export const ESCAPE_PRIORITY = 0; export const useEscape = () => {}; export const useCloseLayer = () => {}',
      dialog: "import {createElement as h} from 'react'; export const Dialog = ({children,...props}) => h('mock-dialog',props,...children)",
      controls: "import {createElement as h} from 'react'; export const SelectMenu = props => h('mock-select',props)",
      boundary: "import {createElement as h} from 'react'; export const OverlayBoundary = ({children,...props}) => h('mock-boundary',props,...children)",
      settings: 'export const SettingsDialog = () => null; export const preloadSettingsDialog = () => {}',
      lazy: "import {createElement as h} from 'react'; export const createChunkLoader = load => load; export const scheduleIdlePreload = () => () => {}; export const createRetryableLazy = (_load,pick) => {const exportName=pick(new Proxy({}, {get:(_target,key)=>key})); return props => h('mock-overlay',{...props,exportName})}",
    }[path], loader: 'js' }))
  } }],
})))

const config = { botId: 'bot', voiceId: 'voice', persona: {}, instructions: '', replyLanguage: 'zh' }
const plain = value => JSON.parse(JSON.stringify(value))
const all = (node, predicate) => !node || typeof node !== 'object' ? [] : [...(predicate(node) ? [node] : []), ...(node.children ?? []).flatMap(child => all(child, predicate))]
const createHarness = () => {
  const fake = makeStatefulReact()
  fake.React.Suspense = 'suspense'
  const storage = new Map(), calls = []
  const sandbox = {
    AbortController, AbortSignal, URL, TextEncoder, structuredClone, crypto: globalThis.crypto, console, setTimeout, clearTimeout,
    setInterval: () => 0, clearInterval() {},
    require: name => name === 'react' ? fake.React : name === 'react-dom' ? { createPortal: node => node } : {},
    __testCall: async (...args) => { calls.push(args); return { available: true, configured: true, config } },
    localStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, String(value)), removeItem: key => storage.delete(key) },
    navigator: { language: 'en', platform: 'Win32' },
    window: { innerWidth: 1280, addEventListener() {}, removeEventListener() {} },
    document: { hidden: false, body: {}, documentElement: { dataset: {} }, createElement: () => ({ style: {}, dataset: {}, remove() {} }), addEventListener() {}, removeEventListener() {}, baseURI: 'http://127.0.0.1:9876/' },
    WebSocket: class { constructor() { assert.fail('constructing a Desktop controller must not open a network socket') } },
    AudioContext: class { constructor() { assert.fail('constructing a Desktop controller must not open audio') } },
  }
  sandbox.globalThis = sandbox
  const load = index => {
    const module = { exports: {} }
    runInNewContext(bundles[index].outputFiles[0].text, { ...sandbox, module, exports: module.exports })
    return module.exports
  }
  const team = load(0).createTeam()
  const Overlays = load(1).Overlays
  const roster = { ready: false, byId: { chat: { id: 'bot', name: 'Tutor' } }, roomsById: {} }
  const hooks = {
    useRoster: selector => selector(roster), useUi: selector => selector(team.snapshots.ui()),
    useSessions: selector => selector({ byId: {} }), useRegistry: selector => selector({}),
    useSessionStatus: selector => selector(new Map()), useActivity: selector => selector({}),
    useWork: selector => selector({}), useComputer: selector => selector({}), useBotCompletions: selector => selector({}),
  }
  const render = () => fake.render(fake.React.createElement(Overlays, { ...hooks, actions: team.actions }))
  return { fake, team, render, calls, config }
}

test('Desktop shared actions lazily construct an inert MOSS-Live controller instead of undefined', async () => {
  const h = createHarness()
  const controller = await h.team.actions.createMossLive(config, { onState() {}, onError() {} })
  assert.ok(controller, 'Desktop host must implement the shared controller factory')
  for (const method of ['open', 'snapshot', 'microphone', 'sendText', 'stopAnswer', 'end', 'disconnect']) assert.equal(typeof controller[method], 'function')
  assert.equal(controller.snapshot().state, 'disconnected')
  assert.equal(controller.snapshot().botId, 'bot')
  assert.deepEqual(h.calls, [])
  h.fake.unmount()
})

test('Desktop realtime menu action selects the MOSS view inside the existing lazy boundary', () => {
  const h = createHarness()
  h.team.actions.openMossLive('chat')
  assert.equal(h.team.snapshots.ui().view, 'moss-live')
  assert.deepEqual(plain(h.team.snapshots.ui().mossLivePanel), { sessionId: 'chat', collapsed: false })
  const tree = h.render()
  const panel = all(tree, node => node.type === 'mock-overlay' && node.props.exportName === 'BotPanel')[0]
  assert.ok(panel, 'Desktop MOSS action must mount the existing BotPanel host')
  assert.equal(panel.props.pane.view, 'moss-live')
  assert.deepEqual(plain(panel.props.mossLivePanel), { sessionId: 'chat', collapsed: false })
  h.team.actions.closePanel()
  assert.equal(h.team.snapshots.ui().mossLivePanel.collapsed, true)
  h.team.actions.expandMossLive('chat')
  assert.equal(h.team.snapshots.ui().mossLivePanel.collapsed, false)
  assert.equal(all(tree, node => node.props?.exportName === 'VoiceMode').length, 0)
  assert.equal(all(tree, node => node.props?.exportName === 'MossLiveMode').length, 0)
  h.fake.unmount()
})

test('Desktop mode changes reset the voice identity and preserve the classic path and dismissal', () => {
  const h = createHarness()
  h.team.actions.openMossLive('chat')
  const liveTree = h.render()
  assert.equal(h.team.snapshots.ui().mossLivePanel.collapsed, false)
  h.team.actions.openVoice('chat')
  const classicTree = h.render()
  const classic = all(classicTree, node => node.props?.exportName === 'VoiceMode')[0]
  assert.ok(classic)
  assert.equal(h.team.snapshots.ui().mossLivePanel, null)
  assert.equal(all(classicTree, node => node.props?.exportName === 'MossLiveMode').length, 0)
  all(classicTree, node => node.type === 'mock-boundary' && node.props.name === 'voice')[0].props.onDismiss()
  assert.equal(h.team.snapshots.ui().voice, null)
  assert.equal(all(h.render(), node => ['MossLiveMode', 'VoiceMode'].includes(node.props?.exportName)).length, 0)
  h.fake.unmount()
})

test('Desktop realtime status uses the authenticated shared API action', async () => {
  const h = createHarness()
  const status = await h.team.actions.mossLiveStatus('bot')
  assert.deepEqual(plain(status), { available: true, configured: true, config })
  assert.deepEqual(plain(h.calls), [['speech-live-status', { botId: 'bot' }]])
  h.fake.unmount()
})
