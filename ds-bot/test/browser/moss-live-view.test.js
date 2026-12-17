import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { chromium } from 'playwright-core'
import { startMossLivePreview } from '../../dev/moss-live-preview.mjs'

const launch = () => chromium.launch({ headless: true, ...(process.env.BROWSER_EXECUTABLE_PATH ? { executablePath: process.env.BROWSER_EXECUTABLE_PATH } : {}) }).catch(error => {
  if (process.env.BROWSER_EXECUTABLE_PATH) throw error
  return chromium.launch({ channel: 'chrome', headless: true })
})
const setup = async t => {
  const preview = await startMossLivePreview()
  t.after(() => preview.close())
  const browser = await launch()
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 }, reducedMotion: 'reduce' })
  const errors = [], remote = []
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/*', route => {
    if (new URL(route.request().url()).origin === preview.origin) return route.continue()
    remote.push(route.request().url()); return route.abort()
  })
  const open = async query => {
    await page.goto(`${preview.origin}/${query ?? ''}`)
    await page.getByRole('button', { name: 'Connect', exact: true }).waitFor({ timeout: 5000 })
  }
  return { page, open, errors, remote }
}

test('real-browser mock voice lifecycle is explicit and never accesses a device or remote service', async t => {
  const h = await setup(t), { page } = h
  await h.open()
  assert.deepEqual(await page.evaluate(() => window.__mossPreview.calls), [['status', 'chat']])
  assert.equal(await page.getByRole('button', { name: 'Turn microphone on' }).isDisabled(), true)
  await page.getByRole('button', { name: 'Connect', exact: true }).click()
  await page.getByRole('status').filter({ hasText: 'Connecting…' }).waitFor()
  assert.equal(await page.getByRole('button', { name: 'Turn microphone on' }).isDisabled(), true)
  await page.evaluate(() => window.__mossPreview.resolveOpen())
  await page.getByRole('button', { name: 'Turn microphone on' }).waitFor({ state: 'visible' })
  await page.waitForFunction(() => !document.querySelector('button[aria-label="Turn microphone on"]').disabled)
  assert.equal(await page.evaluate(() => window.__mossPreview.calls.some(call => call[0] === 'mic' && call[1])), false)
  await page.getByRole('button', { name: 'Turn microphone on' }).click()
  await page.getByRole('button', { name: 'Turn microphone off' }).waitFor()
  await page.getByRole('textbox', { name: 'Message for this call' }).fill('A mock call message')
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await page.getByRole('log', { name: 'Call transcript' }).filter({ hasText: 'A mock call message' }).waitFor()
  await page.getByRole('button', { name: 'Stop answer' }).click()
  await page.evaluate(() => window.__mossPreview.publish({ state: 'disconnected', microphoneEnabled: false }))
  await page.getByRole('button', { name: 'Reconnect' }).click()
  await page.waitForFunction(() => window.__mossPreview.calls.filter(call => call[0] === 'open').length === 2)
  assert.equal(await page.evaluate(() => window.__mossPreview.calls.filter(call => call[0] === 'open').at(-1)[1].resume), true)
  assert.equal(await page.getByRole('button', { name: 'Turn microphone on' }).getAttribute('aria-pressed'), 'false')
  await page.getByRole('button', { name: 'Hang up' }).click()
  await page.getByRole('status').filter({ hasText: 'Ending call…' }).waitFor()
  await page.getByRole('button', { name: 'Close realtime voice' }).click()
  await page.getByText('Mock call preview closed').waitFor()
  assert.deepEqual(await page.evaluate(() => window.__mossPreview.denied), [])
  assert.deepEqual(h.errors, []); assert.deepEqual(h.remote, [])
})

test('real-browser loading, readonly and unavailable states never prepare a connection', async t => {
  const h = await setup(t), { page } = h
  for (const [scenario, label] of [['loading', 'Loading…'], ['readonly', 'This session is read-only'], ['no-key', 'Set up MOSS-Live credentials to connect'], ['unavailable', 'Realtime voice is unavailable']]) {
    await h.open(`?scenario=${scenario}`)
    await page.getByRole('status').filter({ hasText: label }).waitFor()
    assert.equal(await page.getByRole('button', { name: 'Connect', exact: true }).isDisabled(), true)
    assert.equal(await page.getByRole('button', { name: 'Turn microphone on' }).isDisabled(), true)
    assert.equal(await page.evaluate(() => window.__mossPreview.calls.some(call => call[0] !== 'status')), false)
  }
  assert.deepEqual(h.errors, []); assert.deepEqual(h.remote, [])
})

test('screen and visual reminder controls are independent in the real-browser mock surface', async t => {
  const h = await setup(t), { page } = h
  await h.open()
  await page.getByRole('button', { name: 'Connect', exact: true }).click()
  await page.evaluate(() => window.__mossPreview.resolveOpen())
  await page.waitForFunction(() => !document.querySelector('button[aria-label="Share screen"]').disabled)
  await page.getByRole('button', { name: 'Visual reminders off', exact: true }).click()
  await page.getByRole('button', { name: 'Visual reminders on', exact: true }).waitFor()
  assert.equal(await page.getByRole('button', { name: 'Share screen', exact: true }).getAttribute('aria-pressed'), 'false')
  await page.getByRole('button', { name: 'Share screen', exact: true }).click()
  await page.getByRole('status').filter({ hasText: 'Screen shared with MOSS' }).waitFor()
  await page.getByRole('button', { name: 'Visual reminders on', exact: true }).click()
  await page.getByRole('button', { name: 'Visual reminders off', exact: true }).waitFor()
  assert.equal(await page.getByRole('button', { name: 'Stop sharing', exact: true }).getAttribute('aria-pressed'), 'true')
  await page.getByRole('button', { name: 'Stop sharing', exact: true }).click()
  assert.equal(await page.getByRole('button', { name: 'Share screen', exact: true }).getAttribute('aria-pressed'), 'false')
  assert.deepEqual(await page.evaluate(() => window.__mossPreview.denied), [])
  assert.deepEqual(h.errors, []); assert.deepEqual(h.remote, [])
})

test('real-browser hangup receipt and Bot switch cannot re-enable an old microphone', async t => {
  const h = await setup(t), { page } = h
  await h.open('?dark=1')
  await page.getByRole('button', { name: 'Connect', exact: true }).click()
  await page.evaluate(() => window.__mossPreview.resolveOpen())
  await page.waitForFunction(() => !document.querySelector('button[aria-label="Turn microphone on"]').disabled)
  await page.getByRole('button', { name: 'Hang up' }).click()
  await page.evaluate(() => window.__mossPreview.resolveEnd())
  await page.getByRole('status').filter({ hasText: 'Call ended' }).waitFor()
  assert.equal(await page.getByRole('button', { name: 'Turn microphone on' }).isDisabled(), true)
  await page.evaluate(() => window.__mossPreview.switchBot())
  await page.getByRole('button', { name: 'Speaking Bot' }).filter({ hasText: 'Language tutor' }).waitFor()
  await page.evaluate(() => window.__mossPreview.controllers[0].publish({ state: 'ready', microphoneEnabled: true, transcripts: [{ id: 'stale', role: 'assistant', text: 'STALE_BOT_TEXT' }] }))
  assert.equal(await page.getByText('STALE_BOT_TEXT', { exact: true }).count(), 0)
  assert.equal(await page.getByRole('button', { name: 'Turn microphone on' }).isDisabled(), true)
  assert.deepEqual(await page.evaluate(() => window.__mossPreview.denied), [])
  assert.deepEqual(h.errors, []); assert.deepEqual(h.remote, [])
})

test('real-browser voice layout matrix keeps transcript and controls within the viewport', async t => {
  const h = await setup(t), { page } = h
  const directory = process.env.MOSS_LIVE_AUDIT_DIR ?? mkdtempSync(join(tmpdir(), 'dsb-moss-visual-'))
  const violations = []
  for (const [name, width, height, dark, zoom, scenario] of [
    ['wide-light', 1200, 800, false, 1, 'normal'], ['wide-dark', 1200, 800, true, 1, 'normal'],
    ['narrow-light', 390, 844, false, 1, 'normal'], ['narrow-dark', 390, 844, true, 1, 'normal'],
    ['zoom200-light', 1200, 800, false, 2, 'normal'], ['zoom200-dark', 1200, 800, true, 2, 'normal'],
    ['loading', 390, 844, false, 1, 'loading'], ['readonly', 390, 844, true, 1, 'readonly'],
    ['long-name', 390, 844, false, 1, 'no-key'], ['unavailable', 390, 844, false, 1, 'unavailable'],
    ['sharing-zoom200', 1200, 800, true, 2, 'sharing'], ['screen-error-narrow', 390, 844, false, 1, 'screen-error'],
  ]) {
    await page.setViewportSize({ width, height })
    await h.open(`?scenario=${scenario}&dark=${Number(dark)}${name === 'long-name' ? '&longName=1' : ''}`)
    await page.evaluate(zoom => { document.documentElement.style.zoom = zoom }, zoom)
    if (['normal', 'sharing', 'screen-error'].includes(scenario)) {
      await page.getByRole('button', { name: 'Connect', exact: true }).click()
      await page.evaluate(() => window.__mossPreview.resolveOpen())
      await page.waitForFunction(() => window.__mossPreview.controllers[0]?.snapshot().state === 'ready')
      await page.evaluate(() => window.__mossPreview.longTranscript())
      if (scenario === 'sharing') {
        await page.getByRole('button', { name: 'Share screen', exact: true }).click()
        await page.getByRole('button', { name: 'Visual reminders off', exact: true }).click()
      }
      if (scenario === 'screen-error') await page.evaluate(() => window.__mossPreview.publish({ screenError: 'screen_unavailable' }))
      await page.getByRole('log', { name: 'Call transcript' }).filter({ hasText: 'Heard response.' }).waitFor()
      assert.equal(await page.getByText('UNPLAYED_PRIVATE_TEXT', { exact: true }).count(), 0)
      const log = page.getByRole('log', { name: 'Call transcript' })
      const scroll = await log.evaluate(node => {
        node.scrollTop = node.scrollHeight
        const last = node.lastElementChild
        const range = document.createRange()
        range.selectNodeContents(last)
        range.setStart(last.lastChild, Math.max(0, last.lastChild.textContent.length - 19))
        const tail = range.getBoundingClientRect(), bounds = node.getBoundingClientRect()
        return { height: node.clientHeight, overflow: node.scrollHeight > node.clientHeight, tailVisible: tail.top >= bounds.top - 1 && tail.bottom <= bounds.bottom + 1, clamp: getComputedStyle(last).webkitLineClamp }
      })
      assert.ok(scroll.height >= 44, `${name}: transcript minimum height ${scroll.height}`)
      assert.equal(scroll.overflow, true, `${name}: long transcript must scroll`)
      assert.equal(scroll.tailVisible, true, `${name}: final words must be visible after scrolling`)
      assert.ok(!['4', '3', '2', '1'].includes(scroll.clamp), `${name}: transcript rows must not be line-clamped`)
    }
    const metrics = await page.evaluate(() => {
      const outside = [...document.querySelectorAll('button,input')].map(node => ({ text: node.getAttribute('aria-label') || node.textContent, rect: node.getBoundingClientRect().toJSON() })).filter(({ rect }) => rect.left < -1 || rect.right > innerWidth + 1 || rect.top < -1 || rect.bottom > innerHeight + 1)
      const log = document.querySelector('[role="log"]')
      return { outside, transcript: { clientHeight: log.clientHeight, scrollHeight: log.scrollHeight }, horizontalOverflow: document.documentElement.scrollWidth > innerWidth }
    })
    await page.screenshot({ path: join(directory, `${name}.png`), fullPage: true })
    if (metrics.outside.length || metrics.horizontalOverflow) violations.push({ name, ...metrics })
    t.diagnostic(`${name}: ${JSON.stringify(metrics)}`)
  }
  t.diagnostic(`Screenshots: ${directory}`)
  assert.deepEqual(h.errors, []); assert.deepEqual(h.remote, [])
  assert.equal(violations.length, 0, `voice controls must remain visible at narrow widths and 200% zoom: ${JSON.stringify(violations.map(({ name, outside }) => ({ name, outside: outside.map(item => item.text) })))}`)
})
