import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { chromium } from '../../.tests/yjs-driver/node_modules/playwright-core/index.mjs'

const [port, report] = process.argv.slice(2)
const base = 'http://127.0.0.1:' + port
const fixturePassword = process.env.INKSTONE_BENCH_PASSWORD
assert(fixturePassword, 'Set INKSTONE_BENCH_PASSWORD for the disposable fixture account')
const browser = await chromium.launch({ channel: 'chrome', headless: true })
try {
  const { merge } = JSON.parse(await readFile(report, 'utf8'))
  const context = await browser.newContext({ serviceWorkers: 'block' })
  assert.equal((await context.request.post(base + '/api/auth/login', {
    headers: { 'X-Inkstone-Client': '1' },
    data: { username: 'yjs-compare', password: fixturePassword },
  })).status(), 200)
  const page = await context.newPage()
  await page.goto(base + '/n/' + merge.noteId + '?yjsProbe=' + merge.noteId)
  await page.waitForFunction(() => {
    const editor = document.querySelector('.cm-content')
    const text = editor?.cmTile?.root.view.state.doc.toString()
    return text?.includes('ALPHA') && text?.includes('BETA')
  }, undefined, { timeout: 10_000 })
  const markdown = await page.locator('.cm-content').evaluate(editor => editor.cmTile.root.view.state.doc.toString())
  const sha256 = createHash('sha256').update(markdown).digest('hex')
  assert.equal(sha256, merge.sha256)
  console.log(JSON.stringify({ coldWorkerRestoredIdenticalMarkdown: true, noteId: merge.noteId, sha256 }))
} finally {
  await browser.close()
}
