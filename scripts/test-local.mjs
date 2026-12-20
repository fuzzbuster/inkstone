import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'

const [major, minor] = process.versions.node.split('.').map(Number)
if (major !== 24 || minor < 15) {
  console.error('Local verification requires Node ^24.15.0. Use the version in .nvmrc.')
  process.exit(1)
}

let server

function start(script, args = [], options = {}) {
  const child = spawn(process.execPath, [process.env.npm_execpath, 'run', script, ...args], {
    stdio: 'inherit',
    ...options,
  })
  const done = new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', (code, signal) => resolve({ code, signal }))
  })
  return { child, done }
}

async function run(script, args = []) {
  const { code, signal } = await start(script, args).done
  if (code !== 0) throw new Error(`${script} failed (${signal ?? code})`)
}

async function stopServer() {
  const current = server
  server = undefined
  if (!current || current.child.exitCode !== null || current.child.signalCode !== null) return
  if (process.platform === 'win32') {
    await new Promise((resolve) => spawn('taskkill', ['/pid', String(current.child.pid), '/T', '/F'])
      .once('exit', resolve))
  } else {
    process.kill(-current.child.pid, 'SIGTERM')
    const stopped = await Promise.race([current.done.then(() => true), delay(5_000).then(() => false)])
    if (!stopped) process.kill(-current.child.pid, 'SIGKILL')
  }
  await current.done
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    void stopServer().finally(() => process.exit(signal === 'SIGINT' ? 130 : 143))
  })
}

try {
  for (const script of ['i18n:check', 'comments:check', 'test:unit', 'build:demo', 'build:kv', 'build']) {
    await run(script)
  }
  for (const script of ['dev', 'dev:kv']) {
    const socket = createServer()
    await new Promise((resolve, reject) => {
      socket.once('error', reject)
      socket.listen(0, '127.0.0.1', resolve)
    })
    const { port } = socket.address()
    await new Promise((resolve) => socket.close(resolve))
    const base = `http://127.0.0.1:${port}`
    console.log(`\nVerifying ${script} at ${base} with disposable storage`)
    server = start(script, ['--', '--host', '127.0.0.1', '--port', String(port), '--strictPort'], {
      detached: process.platform !== 'win32',
      env: { ...process.env, INKSTONE_EPHEMERAL_DEV: '1', WRANGLER_SEND_METRICS: 'false' },
    })
    const deadline = Date.now() + 45_000
    while (true) {
      if (server.child.exitCode !== null || server.child.signalCode !== null) {
        throw new Error(`${script} exited before becoming ready`)
      }
      try {
        const response = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1_000) })
        if (response.ok && (await response.json()).ok === true) break
      } catch {}
      if (Date.now() >= deadline) throw new Error(`${script} did not become ready at ${base}`)
      await delay(200)
    }
    try {
      await run('test:e2e', ['--', base])
    } finally {
      await stopServer()
    }
  }
  console.log('\nLocal verification passed for R2, KV, and the browser-only demo build.')
} catch (error) {
  console.error(error)
  process.exitCode = 1
} finally {
  await stopServer()
}
