import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { benchPlan, isolatedEnv, prepareBench, runBench, sameProcess, WindowsController } from '../dev/bench-windows.mjs'

const options = root => ({ root, name: 'mlm-supervisor-test', webPort: 3196, mockPort: 8896 })
const fixture = (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-windows-bench-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

test('Windows bench confines new data and rejects unsafe names, ports, and reuse', () => {
  for (const name of ['smoke', '../mlm-test', 'mlm-../test', 'mlm-']) {
    assert.throws(() => benchPlan({ ...options(tmpdir()), name }))
  }
  for (const webPort of [3080, 0, 65536, 8896, '3196']) {
    assert.throws(() => benchPlan({ ...options(tmpdir()), webPort }))
  }
})

test('Windows bench environment drops credentials, proxies, Node hooks, and user paths', () => {
  const plan = benchPlan(options(tmpdir()))
  const env = isolatedEnv(plan, { SystemRoot: 'C:\\Windows', PATH: 'C:\\private-cli', OPENAI_API_KEY: 'not-inherited',
    HTTP_PROXY: 'http://private', NODE_OPTIONS: '--import private', CODEX_HOME: 'private', DSH_HOME: 'private', DS_BOT_WORKSPACE: 'private' })
  assert.equal(env.OPENAI_API_KEY, undefined)
  assert.equal(env.HTTP_PROXY, undefined)
  assert.equal(env.NODE_OPTIONS, undefined)
  assert.equal(env.CODEX_HOME, undefined)
  assert.equal(env.DS_BOT_WORKSPACE, undefined, 'the original smoke uses the plugin default bot/workspace')
  assert.equal(env.PATH.includes('private-cli'), false)
  assert.equal(env.DSH_HOME, plan.home)
  assert.equal(env.USERPROFILE, join(plan.home, 'user'))
  assert.equal(env.TEMP, plan.scratch)
  assert.equal(env.TMP, plan.scratch)
  assert.equal(dirname(plan.scratch), dirname(plan.home))
  assert.notEqual(plan.scratch, plan.home)
  assert.equal(env.DEEPSEEK_BASE_URL, 'http://127.0.0.1:8896/v1')
  assert.equal(env.DEEPSEEK_API_KEY, 'mock-key')
  assert.equal(env.DSH_TELEMETRY_DISABLED, '1')
})

test('Windows bench prepares only a fresh profile with public bundle config and a local plugin link', (t) => {
  const plan = benchPlan(options(fixture(t)))
  prepareBench(plan, { linkPlugin: false })
  const manifest = JSON.parse(readFileSync(join(plan.profile, 'package.json'), 'utf8'))
  assert.deepEqual(manifest.dsh.profile.bundles, ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'ds-bot'])
  assert.equal(manifest.dependencies['ds-bot'], `link:${plan.plugin.replaceAll('\\', '/')}`)
  const patch = JSON.parse(readFileSync(plan.patch, 'utf8'))
  assert.equal(patch.find(row => row.id === 'bot').config.checkRatio, 0.45)
  assert.equal(patch.find(row => row.id === 'llm-deepseek').config.baseURL, 'http://127.0.0.1:8896/v1')
  assert.equal(patch.find(row => row.id === 'directory-picker').name, '@deepseek-ai/dsh-host-directory-picker-browse')
  assert.equal(patch.find(row => row.id === 'llm-deepseek-account').disabled, true)
  assert.throws(() => prepareBench(plan, { linkPlugin: false }), /already exists/)
})

test('Windows bench creates fresh scratch outside DSH_HOME for smoke project folders', (t) => {
  const plan = benchPlan(options(fixture(t)))
  prepareBench(plan, { linkPlugin: false })
  const scratch = JSON.parse(readFileSync(join(plan.scratch, 'bench-scratch.json'), 'utf8'))
  assert.equal(scratch.home, plan.home)
  assert.equal(scratch.name, plan.name)
  assert.equal(realpathSync(plan.scratch), plan.scratch)
  const project = execFileSync(plan.node, ['--input-type=module', '-e',
    'import {mkdtempSync} from "node:fs"; import {tmpdir} from "node:os"; import {join} from "node:path"; process.stdout.write(mkdtempSync(join(tmpdir(), "ds-bot-smoke-folder-")))'], {
    cwd: plan.workspace, env: isolatedEnv(plan), windowsHide: true, encoding: 'utf8',
  })
  assert.equal(dirname(project), plan.scratch)
  assert.equal(project.startsWith(`${plan.home}\\`), false)
  assert.equal(project.startsWith(`${plan.home}/`), false)
})

for (const kind of ['existing directory', 'junction']) {
  test(`Windows bench rejects scratch ${kind} without touching existing files`, (t) => {
    const root = fixture(t)
    const plan = benchPlan(options(root))
    const target = kind === 'junction' ? join(root, 'unrelated') : plan.scratch
    mkdirSync(target)
    writeFileSync(join(target, 'untouched.txt'), 'keep')
    if (kind === 'junction') symlinkSync(target, plan.scratch, 'junction')
    assert.throws(() => prepareBench(plan, { linkPlugin: false }), /already exists|symbolic link/)
    assert.equal(readFileSync(join(target, 'untouched.txt'), 'utf8'), 'keep')
  })
}

test('Windows process ownership requires PID, executable, creation time and command line', () => {
  const held = { pid: 42, executable: 'C:\\Node\\node.exe', started: '2026-12-16T00:00:00Z', command: 'node fake.mjs' }
  assert.equal(sameProcess(held, { ...held, executable: 'c:\\node\\NODE.exe' }), true)
  for (const patch of [{ pid: 43 }, { executable: 'C:\\other.exe' }, { started: 'later' }, { command: 'node user.mjs' }]) {
    assert.equal(sameProcess(held, { ...held, ...patch }), false)
  }
  assert.equal(sameProcess(held, undefined), false)
})

function fakeController({ failure, portConflict } = {}) {
  const events = []
  let checks = 0
  return {
    events,
    async checkPorts() {
      events.push('ports')
      if (++checks === portConflict) throw new Error('port in use')
    },
    async start(label, executable, args, opts) {
      events.push(`start:${label}`)
      assert.equal(opts.windowsHide, true)
      assert.equal(opts.env.OPENAI_API_KEY, undefined)
      assert.ok(executable)
      if (label === failure) throw new Error(`failed ${label}`)
      return { label, executable, args }
    },
    async waitReady(child) { events.push(`ready:${child.label}`) },
    async wait(child) {
      events.push(`wait:${child.label}`)
      if (child.label === failure) throw new Error('smoke failed')
    },
    async stop(child) { events.push(`stop:${child.label}`) },
  }
}

test('Windows bench drives original smoke, rechecks ports and finally stops all owned children', async (t) => {
  const plan = benchPlan(options(fixture(t)))
  const controller = fakeController()
  await runBench(plan, { controller, prepare: () => {}, cli: 'public-dsh-bin.js', env: {} })
  assert.deepEqual(controller.events, ['ports', 'start:mock', 'ready:mock', 'ports', 'start:web', 'ready:web',
    'start:smoke', 'wait:smoke', 'stop:smoke', 'stop:web', 'stop:mock', 'ports'])
})

for (const failure of ['web', 'smoke']) {
  test(`Windows bench failure at ${failure} still cleans earlier children`, async (t) => {
    const plan = benchPlan(options(fixture(t)))
    const controller = fakeController({ failure })
    await assert.rejects(runBench(plan, { controller, prepare: () => {}, cli: 'public-dsh-bin.js', env: {} }))
    assert.equal(controller.events.includes('stop:mock'), true)
    assert.equal(controller.events.includes('stop:web'), failure === 'smoke')
    assert.equal(controller.events.at(-1), 'ports')
  })
}

test('Windows bench refuses a port stolen between startup checks without launching Web', async (t) => {
  const controller = fakeController({ portConflict: 2 })
  await assert.rejects(runBench(benchPlan(options(fixture(t))), {
    controller, prepare: () => {}, cli: 'public-dsh-bin.js', env: {},
  }), /port in use/)
  assert.equal(controller.events.includes('start:web'), false)
  assert.equal(controller.events.includes('stop:mock'), true)
})

test('Windows bench interruption during smoke still enters cleanup', async (t) => {
  const controller = fakeController()
  const abort = new AbortController()
  controller.wait = async (_record, signal) => {
    abort.abort(new Error('test interruption'))
    signal.throwIfAborted()
  }
  await assert.rejects(runBench(benchPlan(options(fixture(t))), {
    controller, prepare: () => {}, cli: 'public-dsh-bin.js', env: {}, signal: abort.signal,
  }), /test interruption/)
  assert.deepEqual(controller.events.slice(-4), ['stop:smoke', 'stop:web', 'stop:mock', 'ports'])
})

test('Windows bench reports cleanup failures and continues stopping other children', async (t) => {
  const controller = fakeController()
  controller.stop = async (record) => {
    controller.events.push(`stop:${record.label}`)
    if (record.label === 'web') throw new Error('unproven web exit')
  }
  await assert.rejects(runBench(benchPlan(options(fixture(t))), {
    controller, prepare: () => {}, cli: 'public-dsh-bin.js', env: {},
  }), /unproven web exit/)
  assert.equal(controller.events.includes('stop:mock'), true)
})

const identity = (pid, parent = 1) => ({ pid, parent, executable: 'C:\\Node\\node.exe',
  started: `2026-12-16T00:00:0${pid - 10}Z`, command: `node fake-${pid}.mjs` })

function processFixture(t, rows) {
  const controller = new WindowsController(benchPlan(options(fixture(t))))
  const killed = []
  controller.processes = async () => rows
  controller.killTree = async (pid) => {
    killed.push(pid)
    rows = rows.filter(row => row.pid !== pid)
  }
  return { controller, killed }
}

test('Windows cleanup tracks descendants and verifies each identity before tree termination', async (t) => {
  const root = identity(10)
  const child = identity(11, 10)
  const other = identity(12)
  const { controller, killed } = processFixture(t, [root, child, other])
  await controller.stop({ identity: root, owned: new Map([[root.pid, root]]), done: Promise.resolve(), child: {} })
  assert.deepEqual(killed, [10, 11])
})

test('Windows cleanup refuses a reused PID even when executable and command match', async (t) => {
  const root = identity(10)
  const { controller, killed } = processFixture(t, [{ ...root, started: '2026-12-16T01:00:00Z' }])
  await assert.rejects(controller.stop({ identity: root, owned: new Map([[root.pid, root]]), done: Promise.resolve(), child: {} }), /identity changed/)
  assert.deepEqual(killed, [])
})

test('Windows cleanup reaps a tracked orphan without touching an unrelated live parent PID', async (t) => {
  const root = identity(10)
  const orphan = identity(11, 10)
  const { controller, killed } = processFixture(t, [orphan, identity(12)])
  await controller.stop({ identity: root, owned: new Map([[root.pid, root], [orphan.pid, orphan]]), done: Promise.resolve(), child: {} })
  assert.deepEqual(killed, [11])
})

test('Windows process controller verifies and stops a temporary fake child without opening a service', { skip: process.platform !== 'win32' }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-windows-bench-'))
  const plan = benchPlan(options(root))
  prepareBench(plan, { linkPlugin: false })
  const controller = new WindowsController(plan)
  const record = await controller.start('fake', plan.node, ['-e', 'process.stdout.write("fake-ready\\n"); setInterval(() => {}, 1000)'], {
    cwd: plan.workspace, env: isolatedEnv(plan), windowsHide: true,
  })
  t.after(async () => {
    await controller.stop(record)
    rmSync(root, { recursive: true, force: true })
  })
  await record.registered
  assert.equal(record.registrationError, undefined)
  assert.ok(record.identity.started)
  assert.equal(record.identity.executable.toLowerCase(), plan.node.toLowerCase())
  for (const end = Date.now() + 3000; Date.now() < end; await delay(10)) {
    if (readFileSync(join(plan.home, 'fake.out'), 'utf8').includes('fake-ready')) break
  }
  assert.match(readFileSync(join(plan.home, 'fake.out'), 'utf8'), /fake-ready/)
  await controller.stop(record)
  assert.ok(record.child.exitCode !== null || record.child.signalCode !== null)
})
