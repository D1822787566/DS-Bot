import assert from 'node:assert/strict'
import { test } from 'node:test'
import { build } from 'esbuild'
import { makeStatefulReact } from './stateful-react.js'

const bundled = await build({
  stdin: { contents: "export { MossLiveMode, MossLiveSideApp } from './src/client/moss-live-view.js'", resolveDir: process.cwd() },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent', external: ['react'],
  plugins: [{ name: 'mock-carriers', setup(bundler) {
    bundler.onResolve({ filter: /^\.\/(mark|overlay-hooks|ui\/(dialog|controls)|i18n)\.js$/ }, args => ({ path: args.path, namespace: 'mock' }))
    bundler.onLoad({ filter: /.*/, namespace: 'mock' }, ({ path }) => ({ contents: path.includes('mark') ? 'export const BotMark = () => null' : path.includes('controls') ? "import {createElement as h} from 'react'; export const SelectMenu = props => h('mock-select',props,props.options.find(option => option.value === props.value)?.label)" : path.includes('dialog') ? "import { createElement as h } from 'react'; export const Dialog = ({children,...props}) => h('dialog',props,...children)" : path.includes('i18n') ? String.raw`export const t = (text, values={}) => text.replace(/\{(\w+)\}/g, (_, key) => values[key] ?? key)` : 'export const useEscape = () => {}; export const useCloseLayer = () => {}' }))
  } }],
})
const code = bundled.outputFiles[0].text
const tick = async () => { for (let i = 0; i < 12; i++) await Promise.resolve() }
const all = (node, predicate) => !node || typeof node !== 'object' ? [] : [...(predicate(node) ? [node] : []), ...(node.children ?? []).flatMap(child => all(child, predicate))]
const text = node => typeof node === 'string' ? node : (node?.children ?? []).map(text).join(' ')
const setup = (options = {}) => {
  const fake = makeStatefulReact(), module = { exports: {} }
  new Function('module', 'exports', 'require', code)(module, module.exports, () => fake.React)
  assert.equal(typeof module.exports.MossLiveMode, 'function')
  assert.equal(typeof module.exports.MossLiveSideApp, 'function')
  const calls = [], controllers = []
  const config = { botId: 'bot', voiceId: 'voice' }
  const actions = {
    mossLiveStatus: async sessionId => { calls.push(['status', sessionId]); return { available: true, configured: true, config } },
    prepareMossLive: async sessionId => { calls.push(['prepare', sessionId]); return { available: true, configured: true, config } },
    createMossLive(value, callbacks) {
      calls.push(['factory', value])
      let snapshot = { state: 'disconnected', sessionId: null, microphoneEnabled: false, transcripts: [] }
      const controller = {
        callbacks,
        publish(next) { snapshot = { ...snapshot, ...next }; callbacks.onState(snapshot) },
        snapshot: () => snapshot,
        async open(value) { calls.push(['open', value]); controller.publish({ state: 'ready', sessionId: 'moss-session', microphoneEnabled: false }) },
        disconnect() { calls.push(['disconnect']); controller.publish({ state: 'disconnected', microphoneEnabled: false }) },
        end() { calls.push(['end']); return Promise.resolve() },
        sendText(message) { calls.push(['text', message]) },
        stopAnswer() { calls.push(['stop']) },
        microphone(enabled) { calls.push(['mic', enabled]); controller.publish({ microphoneEnabled: enabled }); return Promise.resolve(enabled) },
        screen(enabled) { calls.push(['screen', enabled]); controller.publish({ screenEnabled: enabled, screenBusy: false }); return Promise.resolve(enabled) },
        visualReminders(enabled) { calls.push(['reminders', enabled]); controller.publish({ visualRemindersEnabled: enabled }); return Promise.resolve(enabled) },
      }
      controllers.push(controller)
      return controller
    },
    closeVoice() { calls.push(['close']) },
    openMossLive(id) { calls.push(['switch', id]) },
    send() { assert.fail('live text must not enter the original chat sender') },
    ...options,
  }
  let props = { sessionId: 'chat', paneLeft: 200, roster: { byId: { chat: { id: 'bot', name: 'Tutor' }, other: { id: 'other', name: 'Other' } } }, actions }
  let tree
  const render = updates => { props = { ...props, ...updates }; tree = fake.render(fake.React.createElement(module.exports.MossLiveMode, props)); return tree }
  const button = label => all(tree, n => n.type === 'button' && (n.props['aria-label'] === label || text(n) === label))[0]
  const click = label => { const node = button(label); assert.ok(node, `Missing ${label}`); assert.equal(Boolean(node.props.disabled), false, `${label} disabled`); return node.props.onClick() }
  const settle = async () => { await tick(); return render() }
  const connect = async () => { render(); await settle(); click('Connect'); await settle(); return controllers.at(-1) }
  return { fake, calls, controllers, actions, config, render, button, click, settle, connect, get tree() { return tree } }
}

test('mount only checks status; canonical voice surface does not connect or enable devices', async () => {
  const h = setup()
  h.render(); await h.settle()
  assert.deepEqual(h.calls, [['status', 'chat']])
  assert.equal(h.tree.props.className, 'bt-pane bt-voice-pane bt-moss-live-inline')
  assert.equal(all(h.tree, n => n.type === 'dialog')[0].props.variant, 'stage')
  assert.match(text(h.tree), /Tasks continue in DS Bot and their status appears here/)
  assert.equal(h.button('Turn microphone on').props.disabled, true)
  h.fake.unmount()
})

test('Side App rendering keeps the real MOSS session surface inline and collapses without closing it', async () => {
  const h = setup()
  h.render({ embedded: true, collapsed: false })
  await h.settle()
  assert.equal(h.tree.type, 'div')
  assert.equal(h.tree.props.className, 'bt-moss-live-side')
  assert.equal(all(h.tree, n => n.type === 'dialog')[0].props.variant, 'inline')
  h.render({ embedded: true, collapsed: true })
  const stage = all(h.tree, n => n.type === 'dialog')[0]
  assert.equal(stage.props.dataAttrs['aria-label'], 'Reopen MOSS-Live sidebar')
  stage.props.dataAttrs.onClick()
  assert.deepEqual(h.calls.filter(call => call[0] === 'close'), [])
  h.fake.unmount()
})

test('explicit Connect opens once without microphone; microphone requires another explicit click', async () => {
  const h = setup()
  await h.connect()
  assert.deepEqual(h.calls.filter(c => c[0] === 'open'), [['open', { resume: false }]])
  assert.equal(h.calls.some(c => c[0] === 'mic' && c[1] === true), false)
  h.click('Turn microphone on'); await h.settle()
  assert.equal(h.button('Turn microphone off').props['aria-pressed'], true)
  h.click('Turn microphone off'); await h.settle()
  assert.equal(h.button('Turn microphone on').props['aria-pressed'], false)
  h.fake.unmount()
})

test('screen sharing and visual reminders default off and require separate explicit actions', async () => {
  const h = setup()
  await h.connect()
  assert.equal(h.button('Share screen').props['aria-pressed'], false)
  assert.equal(h.button('Visual reminders off').props['aria-pressed'], false)
  assert.equal(h.calls.some(call => ['screen', 'reminders'].includes(call[0])), false)
  h.click('Visual reminders off')
  assert.deepEqual(h.calls.at(-1), ['reminders', true])
  await h.settle()
  assert.equal(h.calls.some(call => call[0] === 'screen' && call[1]), false)
  h.click('Share screen')
  assert.deepEqual(h.calls.at(-1), ['screen', true], 'permission request must remain in the direct click stack')
  await h.settle()
  assert.equal(h.button('Stop sharing').props['aria-pressed'], true)
  h.click('Visual reminders on'); await h.settle()
  assert.equal(h.button('Stop sharing').props['aria-pressed'], true, 'disabling reminders must not stop sharing')
  h.click('Stop sharing'); await h.settle()
  assert.equal(h.button('Share screen').props['aria-pressed'], false)
  h.fake.unmount()
})

test('screen permission waiting can be cancelled and a late success cannot reactivate the view', async () => {
  const h = setup(), controller = await h.connect(), pending = Promise.withResolvers()
  controller.screen = enabled => { h.calls.push(['screen', enabled]); if (!enabled) { controller.publish({ screenEnabled: false, screenBusy: false }); return false }; controller.publish({ screenBusy: true }); return pending.promise }
  h.click('Share screen'); h.render()
  h.click('Stop sharing'); await h.settle()
  assert.deepEqual(h.calls.filter(call => call[0] === 'screen'), [['screen', true], ['screen', false]])
  pending.resolve(true); await h.settle()
  assert.equal(h.button('Share screen').props['aria-pressed'], false)
  h.fake.unmount()
})

test('screen errors leave microphone and mixed input usable and never reveal device details', async () => {
  const h = setup(), controller = await h.connect()
  controller.screen = () => Promise.reject(new Error('PRIVATE_SCREEN_NAME'))
  h.click('Share screen'); await h.settle()
  assert.match(text(h.tree), /Screen sharing is unavailable/)
  assert.doesNotMatch(text(h.tree), /PRIVATE_SCREEN_NAME/)
  assert.equal(h.button('Turn microphone on').props.disabled, false)
  assert.equal(all(h.tree, node => node.type === 'input')[0].props.disabled, false)
  h.fake.unmount()
})

test('closing and switching identity revoke a pending screen picker before disconnect', async () => {
  const h = setup()
  await h.connect(); h.click('Share screen'); await h.settle()
  h.click('Close realtime voice')
  const teardown = h.calls.slice(-4)
  assert.deepEqual(teardown, [['screen', false], ['mic', false], ['disconnect'], ['close']])
  h.fake.unmount()
})

test('Connect waits for trusted persisted voice configuration and cannot revive a closed panel', async () => {
  const pending = Promise.withResolvers()
  const h = setup({ prepareMossLive: () => pending.promise })
  h.render(); await h.settle(); h.click('Connect'); await h.settle()
  assert.equal(h.controllers.length, 0)
  h.click('Close realtime voice')
  pending.resolve({ available: true, configured: true, config: { botId: 'bot', voiceId: 'persisted-voice' } })
  await h.settle()
  assert.equal(h.controllers.length, 0)
  h.fake.unmount()
})

test('Connect uses the prepared rather than stale preview voice configuration', async () => {
  const prepared = { botId: 'bot', voiceId: 'persisted-voice' }
  const h = setup({ prepareMossLive: async () => ({ available: true, configured: true, config: prepared }) })
  await h.connect()
  assert.deepEqual(h.calls.find(call => call[0] === 'factory'), ['factory', prepared])
  h.fake.unmount()
})

test('a lazy Desktop controller arriving after Close is disposed without opening a connection', async () => {
  const h = setup(), created = Promise.withResolvers(), factory = h.actions.createMossLive
  let controller
  h.actions.createMossLive = (...args) => { controller = factory(...args); return created.promise }
  h.render(); await h.settle(); h.click('Connect'); await h.settle()
  assert.ok(controller)
  assert.equal(h.calls.some(call => call[0] === 'open'), false)
  h.click('Close realtime voice')
  created.resolve(controller); await h.settle()
  assert.equal(h.calls.some(call => call[0] === 'open'), false)
  assert.equal(h.calls.filter(call => call[0] === 'disconnect').length, 1)
  h.fake.unmount()
})

test('opening gates microphone and duplicate connect; late completion after close is ignored', async () => {
  const h = setup()
  h.render(); await h.settle()
  const create = h.actions.createMossLive
  const pending = Promise.withResolvers()
  h.actions.createMossLive = (...args) => { const controller = create(...args); controller.open = () => pending.promise; return controller }
  h.click('Connect'); await h.settle()
  assert.equal(h.controllers.length, 1)
  assert.equal(h.button('Turn microphone on').props.disabled, true)
  h.click('Close realtime voice')
  assert.ok(h.calls.some(c => c[0] === 'mic' && c[1] === false))
  assert.equal(h.calls.filter(c => c[0] === 'disconnect').length, 1)
  pending.resolve()
  h.controllers[0].publish({ state: 'ready', microphoneEnabled: true })
  await h.settle()
  assert.equal(h.button('Turn microphone on').props.disabled, true)
  h.fake.unmount()
  assert.equal(h.calls.filter(c => c[0] === 'disconnect').length, 1)
})

test('text uses a unique live message ID; only heard transcript text renders', async () => {
  const h = setup(), controller = await h.connect()
  const send = async value => {
    all(h.tree, n => n.type === 'input')[0].props.onChange({ target: { value } })
    h.render()
    const form = all(h.tree, n => n.type === 'form')[0]
    form.props.onSubmit({ preventDefault() {} })
    await h.settle()
  }
  await send('Hello'); await send('Again')
  const messages = h.calls.filter(c => c[0] === 'text').map(c => c[1])
  assert.deepEqual(messages.map(m => m.text), ['Hello', 'Again'])
  assert.notEqual(messages[0].id, messages[1].id)
  assert.ok(messages.every(m => /^[A-Za-z0-9_-]{1,64}$/.test(m.id) && !m.id.startsWith('item_')))
  controller.publish({ transcripts: [{ id: 'u', role: 'user', text: 'User words' }, { id: 'a', role: 'assistant', text: 'Heard prefix', generatedText: 'UNPLAYED_SECRET', interrupted: true }] })
  h.render()
  assert.match(text(h.tree), /User words/)
  assert.match(text(h.tree), /Heard prefix/)
  assert.doesNotMatch(text(h.tree), /UNPLAYED_SECRET/)
  h.click('Stop answer')
  assert.equal(h.calls.at(-1)[0], 'stop')
  h.fake.unmount()
})

test('hiding a transcript changes only display and retains later revisions when reopened', async () => {
  const h = setup(), controller = await h.connect()
  controller.publish({ transcripts: [{ id: 'input:1', role: 'user', text: 'First' }] })
  h.render(); h.click('Hide transcript'); h.render()
  assert.equal(all(h.tree, node => node.props.role === 'log').length, 0)
  controller.publish({ transcripts: [{ id: 'input:1', role: 'user', text: 'Corrected' }, { id: 'input:2', role: 'assistant', text: 'Heard later' }] })
  h.render(); h.click('Show transcript'); h.render()
  assert.match(text(h.tree), /Corrected/)
  assert.match(text(h.tree), /Heard later/)
  assert.doesNotMatch(text(h.tree), /First/)
  assert.equal(h.calls.filter(call => ['disconnect', 'mic'].includes(call[0])).length, 0)
  h.fake.unmount()
})

test('disconnect disables microphone and Reconnect resumes only a saved session', async () => {
  const h = setup(), controller = await h.connect()
  h.click('Turn microphone on'); await h.settle()
  controller.publish({ state: 'disconnected', microphoneEnabled: true })
  await h.settle()
  assert.equal(h.button('Turn microphone on').props.disabled, true)
  h.click('Reconnect'); await h.settle()
  assert.deepEqual(h.calls.filter(c => c[0] === 'open').at(-1), ['open', { resume: true }])
  assert.equal(h.button('Turn microphone on').props['aria-pressed'], false)
  controller.publish({ state: 'disconnected', sessionId: null })
  await h.settle()
  h.click('Reconnect'); await h.settle()
  assert.deepEqual(h.calls.filter(c => c[0] === 'open').at(-1), ['open', { resume: false }])
  h.fake.unmount()
})

test('unrecoverable calls can explicitly start fresh without replaying previous text or microphone permission', async () => {
  const h = setup(), controller = await h.connect()
  controller.publish({ state: 'disconnected' }); h.render()
  h.click('Start new call'); await h.settle()
  assert.equal(h.controllers.length, 2)
  assert.deepEqual(h.calls.filter(call => call[0] === 'open').at(-1), ['open', { resume: false }])
  assert.equal(h.calls.filter(call => call[0] === 'text').length, 0)
  assert.equal(h.calls.filter(call => call[0] === 'mic' && call[1]).length, 0)
  h.fake.unmount()
})

test('Hang up revokes microphone immediately; a pending receipt cannot block Close', async () => {
  const h = setup(), controller = await h.connect()
  const pending = Promise.withResolvers()
  controller.end = () => { h.calls.push(['end']); return pending.promise }
  h.click('Hang up'); h.render()
  assert.deepEqual(h.calls.slice(-2), [['mic', false], ['end']])
  assert.equal(h.button('Turn microphone on').props.disabled, true)
  h.click('Close realtime voice')
  assert.deepEqual(h.calls.at(-1), ['close'])
  h.fake.unmount()
  pending.resolve()
  await tick()
  assert.equal(h.calls.filter(c => c[0] === 'disconnect').length, 1)
})

test('switching Bot cleans old controller and ignores old callbacks', async () => {
  const h = setup(), controller = await h.connect()
  h.render({ sessionId: 'other' }); await h.settle()
  assert.equal(h.calls.filter(c => c[0] === 'disconnect').length, 1)
  controller.publish({ state: 'ready', transcripts: [{ role: 'assistant', text: 'OLD_BOT_TEXT' }] })
  await h.settle()
  assert.doesNotMatch(text(h.tree), /OLD_BOT_TEXT/)
  assert.match(text(h.tree), /Other/)
  assert.equal(h.button('Turn microphone on').props.disabled, true)
  h.fake.unmount()
})

test('explicit Bot selection synchronously revokes the old microphone before changing identity', async () => {
  const h = setup()
  await h.connect()
  const select = all(h.tree, node => node.type === 'mock-select')[0]
  assert.equal(select.props.label, 'Speaking Bot')
  select.props.onChange('other')
  assert.deepEqual(h.calls.slice(-3), [['mic', false], ['disconnect'], ['switch', 'other']])
  const before = h.calls.length
  select.props.onChange('chat')
  assert.equal(h.calls.length, before, 'a detached old selector cannot revive the previous identity')
  h.fake.unmount()
})

test('late old status cannot authorize the newly selected Bot', async () => {
  const old = Promise.withResolvers(), next = Promise.withResolvers()
  const h = setup({ mossLiveStatus: sessionId => sessionId === 'chat' ? old.promise : next.promise })
  h.render(); h.render({ sessionId: 'other' })
  old.resolve({ available: true, configured: true, config: h.config })
  await h.settle()
  assert.equal(h.button('Connect').props.disabled, true)
  next.resolve({ available: false, configured: false })
  await h.settle()
  assert.equal(h.button('Connect').props.disabled, true)
  h.fake.unmount()
})

test('status and controller errors show fixed text, never upstream details', async () => {
  const h = setup(), controller = await h.connect()
  controller.callbacks.onError({ message: 'PRIVATE_UPSTREAM_KEY', code: 'private' })
  h.render()
  assert.doesNotMatch(text(h.tree), /PRIVATE_UPSTREAM_KEY|private/)
  assert.match(text(h.tree), /Realtime voice is unavailable/)
  h.fake.unmount()
  const failed = setup({ mossLiveStatus: async () => { throw new Error('PRIVATE_STATUS') } })
  failed.render(); await failed.settle()
  assert.doesNotMatch(text(failed.tree), /PRIVATE_STATUS/)
  assert.equal(failed.button('Connect').props.disabled, true)
  failed.fake.unmount()
})

test('detached old controls cannot operate on the newly selected Bot', async () => {
  const h = setup()
  await h.connect()
  const oldClose = h.button('Close realtime voice').props.onClick
  const oldMic = h.button('Turn microphone on').props.onClick
  const oldInput = all(h.tree, n => n.type === 'input')[0].props.onChange
  h.render({ sessionId: 'other' }); await h.settle()
  const before = h.calls.length
  oldClose(); oldMic(); oldInput({ target: { value: 'OLD_DRAFT' } })
  await h.settle()
  assert.equal(h.calls.length, before)
  assert.equal(all(h.tree, n => n.type === 'input')[0].props.value, '')
  h.fake.unmount()
})

test('unmount revokes microphone and disconnects even when cleanup rejects', async () => {
  const h = setup(), controller = await h.connect()
  controller.microphone = () => { h.calls.push(['mic', false]); throw new Error('private microphone detail') }
  controller.disconnect = () => { h.calls.push(['disconnect']); return Promise.reject(new Error('private close detail')) }
  h.fake.unmount()
  await tick()
  assert.deepEqual(h.calls.slice(-2), [['mic', false], ['disconnect']])
})

test('unavailable, unconfigured or read-only status cannot construct a controller', async () => {
  for (const status of [{ available: false, configured: true }, { available: true, configured: false }, { available: true, configured: true, readOnly: true, config: { botId: 'bot', voiceId: 'voice' } }]) {
    const h = setup({ mossLiveStatus: async () => status })
    h.render(); await h.settle()
    const connect = h.button('Connect')
    assert.equal(connect.props.disabled, true)
    connect.props.onClick()
    assert.equal(h.controllers.length, 0)
    h.fake.unmount()
  }
})

test('a double submit before render sends the draft only once', async () => {
  const h = setup()
  await h.connect()
  all(h.tree, n => n.type === 'input')[0].props.onChange({ target: { value: 'One message' } })
  h.render()
  const submit = all(h.tree, n => n.type === 'form')[0].props.onSubmit
  submit({ preventDefault() {} }); submit({ preventDefault() {} })
  assert.equal(h.calls.filter(c => c[0] === 'text').length, 1)
  h.fake.unmount()
})

for (const operation of ['open', 'microphone', 'sendText', 'stopAnswer', 'end']) test(`${operation} rejection is sanitized and remains safely closable`, async () => {
  const h = setup()
  let controller
  if (operation === 'open') {
    const create = h.actions.createMossLive
    h.actions.createMossLive = (...args) => { controller = create(...args); controller.open = () => Promise.reject(new Error('PRIVATE_DETAIL')); return controller }
    h.render(); await h.settle(); h.click('Connect'); await h.settle()
  } else {
    controller = await h.connect()
    controller[operation] = () => Promise.reject(new Error('PRIVATE_DETAIL'))
    if (operation === 'microphone') h.click('Turn microphone on')
    if (operation === 'stopAnswer') h.click('Stop answer')
    if (operation === 'end') h.click('Hang up')
    if (operation === 'sendText') {
      all(h.tree, n => n.type === 'input')[0].props.onChange({ target: { value: 'hello' } })
      h.render()
      all(h.tree, n => n.type === 'form')[0].props.onSubmit({ preventDefault() {} })
    }
    await h.settle()
  }
  assert.match(text(h.tree), /Realtime voice is unavailable/)
  assert.doesNotMatch(text(h.tree), /PRIVATE_DETAIL/)
  h.click('Close realtime voice')
  assert.equal(h.calls.filter(c => c[0] === 'disconnect').length, 1)
  h.fake.unmount()
})

test('a successful hangup shows ended state and leaves Close available', async () => {
  const h = setup()
  await h.connect()
  h.click('Hang up'); await h.settle()
  assert.match(text(h.tree), /Call ended/)
  assert.equal(h.button('Turn microphone on').props.disabled, true)
  h.click('Close realtime voice')
  h.fake.unmount()
})
