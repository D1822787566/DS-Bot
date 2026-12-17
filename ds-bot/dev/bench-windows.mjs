// Windows mock bench, using the installed public dsh CLI and the unchanged smoke driver.
// node dev/bench-windows.mjs mlm-smoke 3196 8896 [--run]
// Without --run this only prepares a NEW isolated home. Logs remain there after exit.
import { spawn, execFile } from 'node:child_process'
import { createWriteStream, existsSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'

const exec = promisify(execFile)
const ROOT = resolve(import.meta.dirname, '..', '..')
const readJson = path => JSON.parse(readFileSync(path, 'utf8'))

export function benchPlan({ root = ROOT, name, webPort, mockPort }) {
  if (!/^mlm-[a-z0-9][a-z0-9-]*$/.test(name ?? '')) throw new Error('bench name must start with mlm- and contain lowercase letters, digits or hyphens')
  for (const port of [webPort, mockPort]) {
    if (!Number.isInteger(port) || port < 1024 || port > 65535 || port === 3080) throw new Error('bench ports must be distinct integers in 1024..65535, excluding 3080')
  }
  if (webPort === mockPort) throw new Error('bench ports must be distinct')
  root = realpathSync(root)
  const home = join(root, `.dsh-test-${name}`)
  const scratch = join(root, `.dsh-test-${name}-scratch`)
  if (dirname(home) !== root) throw new Error('bench home escaped the checkout')
  return { root, name, webPort, mockPort, home, scratch, plugin: join(root, 'ds-bot'), profile: join(home, 'profiles', 'web'),
    patch: join(home, 'bench.patch.json'), workspace: join(home, 'workspace'), node: realpathSync(process.execPath) }
}

export function isolatedEnv(plan, parent = process.env) {
  const systemRoot = parent.SystemRoot ?? parent.SYSTEMROOT ?? 'C:\\Windows'
  return {
    SystemRoot: systemRoot,
    WINDIR: systemRoot,
    ComSpec: join(systemRoot, 'System32', 'cmd.exe'),
    PATH: [dirname(plan.node), join(systemRoot, 'System32'), join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0')].join(delimiter),
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
    HOME: join(plan.home, 'user'),
    USERPROFILE: join(plan.home, 'user'),
    APPDATA: join(plan.home, 'user', 'AppData', 'Roaming'),
    LOCALAPPDATA: join(plan.home, 'user', 'AppData', 'Local'),
    TEMP: plan.scratch,
    TMP: plan.scratch,
    DSH_HOME: plan.home,
    DSH_TELEMETRY_DISABLED: '1',
    DSH_TELEMETRY_MODE: 'DISABLED',
    DEEPSEEK_BASE_URL: `http://127.0.0.1:${plan.mockPort}/v1`,
    DEEPSEEK_API_KEY: 'mock-key',
    MOCK_PORT: String(plan.mockPort),
    MOCK_DELAY_MS: '300',
    MOCK_LOG: join(plan.home, 'mock.jsonl'),
    NO_PROXY: '127.0.0.1,localhost,::1',
  }
}

export function prepareBench(plan, { linkPlugin = true } = {}) {
  // Smoke makes a Bot project under tmpdir(): it must not be inside protected
  // DSH data. Both sibling roots are new, owned by this bench, and never reused.
  if (plan.home !== join(plan.root, `.dsh-test-${plan.name}`)
    || plan.scratch !== join(plan.root, `.dsh-test-${plan.name}-scratch`)) throw new Error('bench directory escaped its planned roots')
  for (const path of [plan.home, plan.scratch]) {
    try {
      const existing = lstatSync(path)
      throw new Error(existing.isSymbolicLink() ? `bench symbolic link is not allowed: ${path}` : `bench directory already exists: ${path}`)
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
  mkdirSync(plan.home)
  mkdirSync(plan.scratch)
  if (lstatSync(plan.home).isSymbolicLink() || realpathSync(plan.home) !== plan.home
    || lstatSync(plan.scratch).isSymbolicLink() || realpathSync(plan.scratch) !== plan.scratch) throw new Error('bench directories must be real planned roots')
  writeFileSync(join(plan.scratch, 'bench-scratch.json'), JSON.stringify({ name: plan.name, home: plan.home, scratch: plan.scratch, createdBy: process.pid }, null, 2), { flag: 'wx' })
  for (const dir of [plan.profile, plan.workspace, join(plan.home, 'user', 'AppData', 'Roaming'), join(plan.home, 'user', 'AppData', 'Local')]) mkdirSync(dir, { recursive: true })
  const manifest = { name: 'dsh-profile-web', private: true, dependencies: { 'ds-bot': `link:${plan.plugin.replaceAll('\\', '/')}` },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'ds-bot'] } } }
  writeFileSync(join(plan.profile, 'package.json'), JSON.stringify(manifest, null, 2))
  // The documented profile node_modules lookup accepts the same local link pnpm creates.
  if (linkPlugin) {
    mkdirSync(join(plan.profile, 'node_modules'))
    symlinkSync(realpathSync(plan.plugin), join(plan.profile, 'node_modules', 'ds-bot'), 'junction')
  }
  const models = [
    { id: 'deepseek-flash', contextWindow: 100_000, maxTokens: 8000, inputModalities: ['text', 'image'] },
    { id: 'deepseek-v4-pro', contextWindow: 100_000, maxTokens: 8000 },
  ]
  const patch = [
    { id: 'bot', config: { checkRatio: 0.45, browser: false } },
    { id: 'llm-deepseek', config: { baseURL: `http://127.0.0.1:${plan.mockPort}/v1`, apiKeyEnv: 'DEEPSEEK_API_KEY', models } },
    { id: 'llm-deepseek-account', disabled: true },
    { id: 'llm-pi-ai', disabled: true },
    { id: 'deepseek-account', disabled: true },
    { id: 'session-telemetry-otel', disabled: true },
    { id: 'desktop-product-telemetry', disabled: true },
    { id: 'directory-picker', name: '@deepseek-ai/dsh-host-directory-picker-browse', config: {} },
  ]
  writeFileSync(plan.patch, JSON.stringify(patch, null, 2))
}

export function installedCli(plan) {
  const packageDir = join(plan.plugin, 'dev', 'harness', 'node_modules', '@deepseek-ai', 'dsh')
  const manifest = readJson(join(packageDir, 'package.json'))
  const pinned = readJson(join(plan.plugin, 'dev', 'harness', 'package.json')).dependencies['@deepseek-ai/dsh']
  if (manifest.version !== pinned) throw new Error('installed DSH does not match the pinned harness version')
  const bin = typeof manifest.bin === 'string' ? manifest.bin : manifest.bin?.dsh
  if (typeof bin !== 'string' || isAbsolute(bin)) throw new Error('DSH has no public CLI entry')
  const path = resolve(packageDir, bin)
  if (!path.startsWith(`${packageDir}\\`) && !path.startsWith(`${packageDir}/`)) throw new Error('DSH CLI entry escaped its package')
  if (!existsSync(path)) throw new Error('installed DSH CLI entry is missing')
  return path
}

export function sameProcess(expected, actual) {
  return actual !== undefined && expected.pid === actual.pid && Boolean(expected.executable)
    && expected.executable.toLowerCase() === actual.executable?.toLowerCase()
    && Boolean(expected.started) && expected.started === actual.started && expected.command === actual.command
}

export async function checkPorts(ports) {
  for (const port of ports) {
    await new Promise((accept, reject) => {
      const server = createServer()
      server.once('error', () => reject(new Error(`bench port ${port} is not available`)))
      server.listen({ host: '127.0.0.1', port, exclusive: true }, () => server.close(accept))
    })
  }
}

export class WindowsController {
  constructor(plan) {
    this.plan = plan
    this.powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    this.taskkill = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe')
  }

  checkPorts(ports) { return checkPorts(ports) }

  async processes(pids) {
    if (!pids.every(pid => Number.isSafeInteger(pid) && pid > 0)) throw new Error('invalid owned process ID')
    if (pids.length === 0) return []
    // Inspect command lines only for the owned IDs and their descendants, never
    // return a machine-wide inventory that might contain another app's secrets.
    const script = `$all = @(Get-CimInstance Win32_Process); $ids = @(${pids.join(',')}); do { $next = @($all | Where-Object { $ids -contains $_.ParentProcessId -and $ids -notcontains $_.ProcessId } | ForEach-Object { $_.ProcessId }); $ids += $next } while ($next.Count -gt 0); @($all | Where-Object { $ids -contains $_.ProcessId }) | Select-Object ProcessId,ParentProcessId,ExecutablePath,CommandLine,@{n="Started";e={$_.CreationDate.ToUniversalTime().ToString("o")}} | ConvertTo-Json -Compress`
    const { stdout } = await exec(this.powershell, ['-NoProfile', '-NonInteractive', '-Command',
      script],
    { windowsHide: true, timeout: 15_000, maxBuffer: 8 * 1024 * 1024 })
    if (stdout.trim() === '') return []
    const rows = JSON.parse(stdout)
    return (Array.isArray(rows) ? rows : [rows]).map(row => ({ pid: row.ProcessId, parent: row.ParentProcessId,
      executable: row.ExecutablePath, command: row.CommandLine, started: row.Started }))
  }

  async start(label, executable, args, options) {
    const path = join(this.plan.home, label === 'web' ? 'web.log' : `${label}.out`)
    const log = createWriteStream(path, { fd: openSync(path, 'wx') })
    const child = spawn(executable, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] })
    child.stdout.pipe(log, { end: false })
    child.stderr.pipe(log, { end: false })
    const record = { label, child, log }
    record.logClosed = new Promise(accept => log.once('close', accept))
    log.on('error', () => { record.logError = new Error(`${label} isolated log could not be written`) })
    record.done = new Promise((accept) => {
      child.once('error', () => { log.end(); accept({ code: 1 }) })
      child.once('close', (code, signal) => { log.end(); accept({ code, signal }) })
    })
    record.owned = new Map()
    // Return the handle before asynchronous inspection: finally must own even a
    // process whose CIM registration fails, rather than lose it in start().
    record.registered = this.processes([child.pid]).then((rows) => {
      const process = rows.find(row => row.pid === child.pid)
      if (process === undefined || process.executable?.toLowerCase() !== executable.toLowerCase()) {
        throw new Error(`${label} process identity could not be verified`)
      }
      record.identity = process
      record.owned.set(process.pid, process)
      writeFileSync(join(this.plan.home, `${label}.process.json`), JSON.stringify(process))
    }).catch(() => {
      record.registrationError = new Error(`${label} process identity could not be verified; inspect its isolated log`)
    })
    return record
  }

  async capture(record) {
    const rows = await this.processes([...record.owned.keys()])
    for (;;) {
      let added = false
      for (const row of rows) {
        const parent = record.owned.get(row.parent)
        if (!record.owned.has(row.pid) && parent !== undefined && sameProcess(parent, rows.find(item => item.pid === parent.pid))
          && row.started >= parent.started) {
          record.owned.set(row.pid, row)
          added = true
        }
      }
      if (!added) break
    }
    return rows
  }

  async waitReady(record, signal) {
    await record.registered
    if (record.registrationError) throw record.registrationError
    const marker = record.label === 'web' ? 'dsh web: http' : 'ds-bot mock on http'
    const path = join(this.plan.home, record.label === 'web' ? 'web.log' : 'mock.out')
    for (const end = Date.now() + 120_000; Date.now() < end; await delay(200)) {
      signal?.throwIfAborted()
      if (record.logError) throw record.logError
      await this.capture(record)
      if (record.child.exitCode !== null || record.child.signalCode !== null) throw new Error(`${record.label} exited before readiness; inspect its isolated log`)
      if (existsSync(path) && readFileSync(path, 'utf8').includes(marker)) return
    }
    throw new Error(`${record.label} did not become ready; inspect its isolated log`)
  }

  async wait(record, signal) {
    await record.registered
    if (record.registrationError) throw record.registrationError
    const timer = setInterval(() => { void this.capture(record).catch(() => {}) }, 1000)
    try {
      const result = await abortable(record.done, signal)
      if (record.logError) throw record.logError
      if (result.code !== 0) throw new Error(`${record.label} failed; inspect its isolated log`)
    } finally { clearInterval(timer) }
  }

  async stop(record) {
    await record.registered
    const rows = await this.capture(record)
    const root = rows.find(row => row.pid === record.identity?.pid)
    // Stop the verified root tree first, preventing new children while the
    // separately tracked descendants of an already-exited root are reaped.
    const held = [...record.owned.values()]
    for (const expected of held) {
      const current = (await this.processes([expected.pid])).find(row => row.pid === expected.pid)
      if (current === undefined) continue
      if (!sameProcess(expected, current)) throw new Error(`${record.label} PID identity changed; refusing to stop it`)
      try { await this.killTree(expected.pid) } catch (error) {
        // A natural exit between inspection and taskkill is already stopped.
        const after = (await this.processes([expected.pid])).find(row => row.pid === expected.pid)
        if (sameProcess(expected, after)) throw error
      }
    }
    if (root !== undefined && !sameProcess(record.identity, root)) throw new Error(`${record.label} PID identity changed`)
    if (record.registrationError && record.child.exitCode === null && record.child.signalCode === null) throw record.registrationError
    let timer
    try {
      await Promise.race([Promise.all([record.done, record.logClosed]), new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${record.label} streams did not close after termination`)), 10_000)
      })])
    } finally { clearTimeout(timer) }
    if (record.logError) throw record.logError
    const remaining = await this.processes(held.map(expected => expected.pid))
    if (held.some(expected => remaining.some(current => sameProcess(expected, current)))) throw new Error(`${record.label} still has owned processes`)
  }

  killTree(pid) {
    return exec(this.taskkill, ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 10_000 })
  }
}

async function abortable(promise, signal) {
  signal?.throwIfAborted()
  if (!signal) return promise
  let stop
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      stop = () => reject(signal.reason ?? new Error('bench interrupted'))
      signal.addEventListener('abort', stop, { once: true })
    })])
  } finally { signal.removeEventListener('abort', stop) }
}

export async function runBench(plan, { controller = new WindowsController(plan), prepare = prepareBench, cli, env = isolatedEnv(plan), signal } = {}) {
  const children = []
  const errors = []
  try {
    signal?.throwIfAborted()
    cli ??= installedCli(plan)
    await controller.checkPorts([plan.webPort, plan.mockPort])
    prepare(plan)
    const opts = { cwd: plan.workspace, env, windowsHide: true }
    const mock = await controller.start('mock', plan.node, [join(plan.plugin, 'dev', 'mock-llm.mjs')], opts)
    children.push(mock)
    await controller.waitReady(mock, signal)
    await controller.checkPorts([plan.webPort])
    const web = await controller.start('web', plan.node, [cli, '--profile', 'web', '--patch', plan.patch, '--no-open', '--host', '127.0.0.1', '--port', String(plan.webPort)], opts)
    children.push(web)
    await controller.waitReady(web, signal)
    const smoke = await controller.start('smoke', plan.node, [join(plan.plugin, 'dev', 'smoke.mjs'), plan.name, String(plan.webPort), '--out', join(plan.home, 'smoke-transcript.json')], opts)
    children.push(smoke)
    await controller.wait(smoke, signal)
  } catch (error) { errors.push(error) } finally {
    for (const child of children.reverse()) {
      try { await controller.stop(child) } catch (error) { errors.push(error) }
    }
    try { await controller.checkPorts([plan.webPort, plan.mockPort]) } catch (error) { errors.push(error) }
  }
  if (errors.length > 0) throw new AggregateError(errors, errors.map(error => error.message).join('; '))
}

async function main() {
  if (process.platform !== 'win32') throw new Error('this supervisor requires Windows')
  const [major, minor] = process.versions.node.split('.').map(Number)
  if (major < 24 || (major === 24 && minor < 9)) throw new Error('the installed DSH requires Node 24.9 or newer')
  const [name, web, mock, action] = process.argv.slice(2)
  if (action !== undefined && action !== '--run') throw new Error('usage: bench-windows.mjs mlm-name web-port mock-port [--run]')
  const plan = benchPlan({ name, webPort: Number(web), mockPort: Number(mock) })
  installedCli(plan)
  if (action === '--run') {
    const abort = new AbortController()
    const stop = () => abort.abort(new Error('bench interrupted'))
    process.on('SIGINT', stop)
    process.on('SIGTERM', stop)
    try { await runBench(plan, { signal: abort.signal }) } finally {
      process.off('SIGINT', stop)
      process.off('SIGTERM', stop)
    }
    console.log(`smoke completed; isolated evidence: ${plan.home}`)
  } else {
    await checkPorts([plan.webPort, plan.mockPort])
    prepareBench(plan)
    console.log(`prepared only; no processes started: ${plan.home}; --run requires a fresh name`)
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1 })
}
