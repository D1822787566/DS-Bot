import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { DICTIONARY, loadAllLocales } from '../src/client/i18n.js'

test('realtime voice controls and screen picker translate across every supported non-English locale', async () => {
  await loadAllLocales()
  const sources = ['../src/client/moss-live-view.js', '../src/client/moss-live-settings.js', '../../app/ui/src/screen-picker.js']
  const keys = new Set(['Turn microphone off', 'Turn microphone on', 'Microphone on', 'Microphone off', 'Share screen', 'Stop sharing',
    'Visual reminders on', 'Visual reminders off', 'Hide transcript', 'Show transcript', 'Call ended', 'Ending call…', 'Disconnected',
    'Realtime voice (MOSS)', 'Male voice', 'Female voice'])
  for (const source of sources) {
    const text = readFileSync(new URL(source, import.meta.url), 'utf8')
    for (const match of text.matchAll(/\bt\(\s*(['"])((?:\\.|(?!\1).)*)\1/g)) keys.add(match[2].replace(/\\(['"])/g, '$1'))
  }
  for (const locale of ['zh', 'zh-TW', 'ja', 'ko', 'es', 'fr', 'de']) {
    for (const key of keys) {
      assert.equal(Object.hasOwn(DICTIONARY[locale], key), true, `${locale}: ${key}`)
      assert.ok(DICTIONARY[locale][key].length > 0, `${locale}: empty ${key}`)
      const tokens = value => [...value.matchAll(/\{([^}]+)\}/g)].map(match => match[1]).sort()
      assert.deepEqual(tokens(DICTIONARY[locale][key]), tokens(key), `${locale}: interpolation ${key}`)
    }
  }
})
