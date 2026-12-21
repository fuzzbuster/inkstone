import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { hashPassword, normalizeUsername, USERNAME_PATTERN, validateNewPassword } from '../src/worker/lib/password.ts'

const wrangler = fileURLToPath(new URL('../node_modules/wrangler/bin/wrangler.js', import.meta.url))

function execute(args, input) {
  try {
    const result = execFileSync(process.execPath, [wrangler, 'd1', 'execute', 'DB', ...args, ...input, '--json'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
    })
    const statements = JSON.parse(result)
    if (!Array.isArray(statements) || statements.some((statement) => statement.success !== true)) {
      throw new Error('D1 did not report successful execution.')
    }
    return statements
  } catch (error) {
    const details = typeof error.stderr === 'string'
      ? error.stderr.replace(/scrypt\$[A-Za-z0-9_$-]+/g, '[password hash]').trim().slice(0, 2000)
      : ''
    throw new Error(details
      ? `Wrangler could not execute against D1 binding DB.\n${details}`
      : 'Wrangler could not execute against D1 binding DB. Check the config, environment, and Cloudflare login.')
  }
}

async function readPassword() {
  const silent = new Writable({ write(_chunk, _encoding, done) { done() } })
  const reader = createInterface({ input: process.stdin, output: silent, terminal: true, historySize: 0 })
  const abort = new AbortController()
  reader.once('SIGINT', () => abort.abort())
  async function ask(prompt) {
    process.stdout.write(prompt)
    try {
      return await reader.question('', { signal: abort.signal })
    } finally {
      process.stdout.write('\n')
    }
  }
  try {
    const password = await ask('New password: ')
    const weak = validateNewPassword(password)
    if (weak) throw new Error(weak)
    if (await ask('Confirm new password: ') !== password) throw new Error('Passwords do not match.')
    return password
  } finally {
    reader.close()
  }
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      config: { type: 'string' },
      'persist-to': { type: 'string' },
      remote: { type: 'boolean' },
    },
  })
  const username = normalizeUsername(positionals[0] ?? '')
  if (positionals.length !== 1 || !USERNAME_PATTERN.test(username) || (values.remote && values['persist-to'])) {
    throw new Error('Usage: npm run reset-owner-password -- USERNAME [--remote] [--config FILE] [--persist-to DIRECTORY]')
  }
  if (!process.stdin.isTTY) throw new Error('Run this command in an interactive terminal.')
  const args = [values.remote ? '--remote' : '--local']
  if (values.config) args.push('--config', values.config)
  if (values['persist-to']) args.push('--persist-to', values['persist-to'])
  const owner = `username = '${username}' AND role = 'owner'`
  const [before] = execute(args, ['--command', `SELECT 1 AS present FROM users WHERE ${owner}`])
  if (before?.results?.[0]?.present !== 1) throw new Error(`Owner "${username}" was not found in this database.`)

  console.log(`Resetting the password for "${username}" in the ${values.remote ? 'remote' : 'local'} D1 database.`)
  const hash = await hashPassword(await readPassword())
  const resetOwner = `SELECT id FROM users WHERE ${owner} AND password_hash = '${hash}'`
  const directory = mkdtempSync(join(tmpdir(), 'inkstone-owner-reset-'))
  try {
    const file = join(directory, 'reset.sql')
    writeFileSync(file, `
      UPDATE users SET password_hash = '${hash}' WHERE ${owner};
      DELETE FROM sessions WHERE user_id IN (${resetOwner});
      DELETE FROM totp_login_challenges WHERE user_id IN (${resetOwner});
    `, { mode: 0o600 })
    execute(args, ['--file', file, '--yes'])
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }

  const [after] = execute(args, ['--command', `SELECT password_hash FROM users WHERE ${owner}`])
  if (after?.results?.[0]?.password_hash !== hash) throw new Error('The owner password update could not be verified.')
  console.log('Owner password reset and existing web sessions revoked.')
}

try {
  await main()
} catch (error) {
  console.error(error.name === 'AbortError' ? 'Password reset cancelled.' : error.message)
  process.exitCode = 1
}
