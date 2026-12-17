import assert from 'node:assert/strict'
import { test } from 'node:test'
import { build } from 'esbuild'
import { makeStatefulReact } from './stateful-react.js'

const bundle = await build({
  stdin: { contents: "export { MossLiveSettings } from './src/client/moss-live-settings.js'", resolveDir: process.cwd() }, bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent', external: ['react'],
  plugins: [{ name: 'settings-carriers', setup(bundler) {
    bundler.onResolve({ filter: /(?:ui\/controls|i18n)\.js$/ }, ({ path }) => ({ path, namespace: 'mock' }))
    bundler.onLoad({ filter: /.*/, namespace: 'mock' }, ({ path }) => ({ contents: path.includes('i18n') ? 'export const t = value => value' : "import {createElement as h} from 'react'; export const SettingCard = ({children,...props}) => h('card',props,...children); export const SettingRow = ({children,...props})=>h('row',props,...children); export const InlineText = props=>h('inline',props); export const SelectMenu = props=>h('picker',props)" }))
  } }],
})
const tick = async () => { for (let i = 0; i < 10; i++) await Promise.resolve() }
const all = (node, predicate) => !node || typeof node !== 'object' ? [] : [...(predicate(node) ? [node] : []), ...(node.children ?? []).flatMap(child => all(child, predicate))]
const setup = () => {
  const fake = makeStatefulReact(), module = { exports: {} }, calls = []
  new Function('module', 'exports', 'require', bundle.outputFiles[0].text)(module, module.exports, () => fake.React)
  assert.equal(typeof module.exports.MossLiveSettings, 'function')
  let props = { bot: { id: 'a', instructions: 'Keep persona', mossLive: { style: 'Original', theme: 'green' } }, actions: { updateBot: async (...args) => calls.push(args) }, run: promise => promise }
  let tree
  const render = patch => { props = { ...props, ...patch }; tree = fake.render(fake.React.createElement(module.exports.MossLiveSettings, props)); return tree }
  const control = label => all(tree, node => node.props.label === label && ['picker', 'inline'].includes(node.type))[0]
  return { fake, calls, render, control, get props() { return props } }
}

test('realtime settings use canonical controls and only verified voice candidates without device requests', () => {
  const h = setup(); h.render()
  assert.equal(h.calls.length, 0)
  const voice = h.control('Voice')
  assert.deepEqual(voice.props.options.map(option => option.value), ['', '6c3152b1-1d4f-4e49-ade3-09f447712fec', '6cc93520-3207-4f7a-bca9-2d560b9c306b'])
  assert.equal(h.control('Voice style').props.value, 'Original')
  assert.equal(h.control('Voice theme').props.value, 'green')
  h.fake.unmount()
})

test('voice, style and theme save partial per-Bot patches without changing the text persona', async () => {
  const h = setup(); h.render()
  h.control('Voice').props.onChange('6cc93520-3207-4f7a-bca9-2d560b9c306b'); await tick(); h.render()
  h.control('Voice style').props.onSave('Speak naturally'); await tick(); h.render()
  h.control('Voice theme').props.onChange('violet'); await tick()
  assert.deepEqual(h.calls, [['a', { mossLive: { voiceId: '6cc93520-3207-4f7a-bca9-2d560b9c306b' } }], ['a', { mossLive: { style: 'Speak naturally' } }], ['a', { mossLive: { theme: 'violet' } }]])
  assert.equal(h.props.bot.instructions, 'Keep persona')
  h.fake.unmount()
})

test('clearing overrides restores automatic voice/theme and inherited style', async () => {
  const h = setup(); h.render()
  h.control('Voice').props.onChange(''); await tick(); h.render()
  h.control('Voice style').props.onSave(''); await tick(); h.render()
  h.control('Voice theme').props.onChange(''); await tick()
  assert.deepEqual(h.calls.map(call => call[1]), [{ mossLive: { voiceId: null } }, { mossLive: { style: null } }, { mossLive: { theme: null } }])
  h.fake.unmount()
})

test('readonly and an in-flight save disable further changes; old Bot handlers cannot save a new Bot', async () => {
  const h = setup(); h.render({ disabled: true })
  assert.equal(h.control('Voice').props.disabled, true)
  h.control('Voice').props.onChange(''); assert.equal(h.calls.length, 0)
  h.render({ disabled: false })
  const pending = Promise.withResolvers()
  h.props.actions.updateBot = (...args) => { h.calls.push(args); return pending.promise }
  const oldSave = h.control('Voice style').props.onSave
  oldSave('one'); oldSave('two'); await tick(); h.render()
  assert.equal(h.calls.length, 1)
  assert.equal(h.control('Voice theme').props.disabled, true)
  h.render({ bot: { id: 'b' } })
  oldSave('old Bot')
  assert.equal(h.calls.length, 1)
  pending.resolve(); await tick(); h.render()
  assert.equal(h.control('Voice').props.disabled, false)
  h.fake.unmount()
})
