import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { createHash } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { chromium } from '../../.tests/yjs-driver/node_modules/playwright-core/index.mjs'

const { BASE_PORT = '17527', PROBE_PORT = '17528', CLIENT_SEED = '0', AUTOSAVE_DELAY = '', RESULT = '.tests/yjs-browser-comparison.json' } = process.env
const fixturePassword = process.env.INKSTONE_BENCH_PASSWORD
assert(fixturePassword, 'Set INKSTONE_BENCH_PASSWORD for the disposable fixture account')
const browser = await chromium.launch({
  channel: 'chrome',
  headless: true,
})
const endpoints = { baseline: 'http://127.0.0.1:' + BASE_PORT, candidate: 'http://127.0.0.1:' + PROBE_PORT }
const credentials = { username: 'yjs-compare', password: fixturePassword, locale: 'en-US' }
const appHeaders = { 'X-Inkstone-Client': '1' }
const result = { observations: [], merge: null }

async function signIn(context, base, allowRegister) {
  const options = { data: credentials, headers: appHeaders }
  const status = await context.request.get(base + '/api/auth/session', options)
  const body = await status.json()
  const method = allowRegister && body.site?.needsSetup ? 'register' : 'login'
  let response = await context.request.post(base + '/api/auth/' + method, options)
  if (allowRegister && response.status() === 401) {
    response = await context.request.post(base + '/api/auth/register', options)
  }
  assert([200, 201].includes(response.status()), JSON.stringify({ method, status: response.status(), body: await response.text() }))
}

async function startPair(variant, lines, label) {
  const base = endpoints[variant]
  const contexts = await Promise.all([browser.newContext({serviceWorkers: 'block'}), browser.newContext({serviceWorkers: 'block'})])
  try {
    await signIn(contexts[0], base, true)
    await signIn(contexts[1], base, false)
    if (variant === 'baseline' && AUTOSAVE_DELAY) {
      const settings = await contexts[0].request.put(base + '/api/settings', {
        data: { editor: { autoSaveDelay: Number(AUTOSAVE_DELAY) } },
        headers: appHeaders,
      })
      assert.equal(settings.status(), 200)
      assert.equal((await settings.json()).editor.autoSaveDelay, Number(AUTOSAVE_DELAY))
    }
    const body = 'Shared start line.\n\n' + Array.from({length: lines}, (_, i) =>
      'Paragraph ' + i + ' describes a shared note with plain text, punctuation, and unique words.\n\n').join('')
    const response = await contexts[0].request.post(base + '/api/notes', {
      data: { title: 'Collaboration comparison ' + label, content: body },
      headers: appHeaders,
    })
    assert.equal(response.status(), 201)
    const note = await response.json()
    const path = base + '/n/' + note.id + (variant === 'candidate' ? '?yjsProbe=' + note.id : '')
    const pages = await Promise.all(contexts.map(ctx => ctx.newPage()))
    const sockets = []
    const errors = []
    const sent = []
    const received = []
    for (let index = 0; index < pages.length; index++) {
      const page = pages[index]
      page.on('pageerror', error => errors.push(error.message))
      page.on('console', msg => {
        if (msg.type() === 'error') errors.push(msg.text())
      })
      page.on('websocket', socket => {
        if (!socket.url().includes('/api/sync/')) return
        sockets.push({ index, url: socket.url() })
        socket.on('framesent', ({payload}) => sent.push({ index, url: socket.url(), bytes: Buffer.byteLength(payload), binary: Buffer.isBuffer(payload) }))
        socket.on('framereceived', ({payload}) => received.push({ index, url: socket.url(), bytes: Buffer.byteLength(payload), binary: Buffer.isBuffer(payload) }))
      })
    }
    const patchRequests = []
    const peerRequests = []
    pages[0].on('request', r => {
      if (r.method() === 'PATCH' && r.url().endsWith('/api/notes/' + note.id)) patchRequests.push(Buffer.byteLength(r.postData()))
    })
    pages[1].on('request', r => {
      if (r.method() === 'GET' && /\/api\/(notes\/|sync\?)/.test(r.url())) peerRequests.push(r.url())
    })
    try {
      if (variant === 'candidate' && CLIENT_SEED === '1') {
        await pages[0].goto(path + '&seed=1')
        await waitForMarker(pages[0], 'Shared start line.')
        await pages[1].goto(path)
      } else {
        await Promise.all(pages.map(page => page.goto(path)))
      }
      await Promise.all(pages.map(page => page.locator('.cm-content .cm-line').first().waitFor({timeout: 10_000})))
      await Promise.all(pages.map(page => waitForMarker(page, 'Shared start line.')))
    } catch (error) {
      throw new Error(JSON.stringify({variant, sockets, errors, message: String(error)}))
    }
    for (const page of pages) await page.locator('.cm-content').evaluate(element => {
      element.focus()
      getSelection().collapse(element.querySelector('.cm-line').firstChild, 0)
    })
    return { base, contexts, pages, sockets, sent, received, errors, patchRequests, peerRequests, note, path, body }
  } catch (error) {
    await Promise.all(contexts.map(ctx => ctx.close()))
    throw error
  }
}

async function waitForMarker(page, marker) {
  await page.waitForFunction(value =>
    document.querySelector('.cm-content')?.textContent.includes(value),
    marker, { timeout: 10_000, polling: 'raf' })
}

async function observe(variant, pair, trial) {
  const marker = 'Trial ' + trial + ' marker. '
  const { pages, sent, received, peerRequests, patchRequests, errors } = pair
  const before = [sent.length, received.length, peerRequests.length, patchRequests.length]
  const t0 = performance.now()
  await pages[0].keyboard.insertText(marker)
  await waitForMarker(pages[1], marker)
  const ms = Number((performance.now() - t0).toFixed(2))
  const collaboration = row => row.url.includes('/collaboration/')
  const senderWsBytes = sent.slice(before[0]).filter(row => row.index === 0 && row.binary && collaboration(row)).reduce((sum, row) => sum + row.bytes, 0)
  const observerWsBytes = received.slice(before[1]).filter(row => row.index === 1 && row.binary && collaboration(row)).reduce((sum, row) => sum + row.bytes, 0)
  const patchBytes = patchRequests.slice(before[3]).reduce((sum, byte) => sum + byte, 0)
  const peerGets = peerRequests.length - before[2]
  if (variant === 'baseline') {
    const note = await pair.contexts[0].request.get(pair.base + '/api/notes/' + pair.note.id, {headers: appHeaders})
    assert((await note.json()).content.includes(marker))
    assert(patchBytes > 0)
    assert(peerGets >= 1)
  } else {
    assert(senderWsBytes > 0)
    assert(observerWsBytes > 0)
    assert.equal(patchBytes, 0)
  }
  result.observations.push({ variant, trial, bodyBytes: Buffer.byteLength(pair.body), ms, senderWsBytes, observerWsBytes, patchBytes, peerGets, errors: errors.splice(0) })
}

async function readMarkdown(page) {
  return page.locator('.cm-content').evaluate(element => element.cmTile.root.view.state.doc.toString())
}

async function merge(pair) {
  const [a, b] = pair.pages
  await b.locator('.cm-content').evaluate(element => {
    const node = element.querySelector('.cm-line').firstChild
    getSelection().collapse(node, node.textContent.length)
  })
  await Promise.all([a.keyboard.insertText('ALPHA '), b.keyboard.insertText(' BETA')])
  await Promise.all(pair.pages.flatMap(page => [waitForMarker(page, 'ALPHA'), waitForMarker(page, 'BETA')]))
  const edited = await readMarkdown(a)
  assert.equal(await readMarkdown(b), edited)
  assert.equal(edited.length, pair.body.length + 'ALPHA '.length + ' BETA'.length + 5 * 'Trial 1 marker. '.length)
  await Promise.all(pair.contexts.map(ctx => ctx.close()))
  const fresh = await browser.newContext({serviceWorkers: 'block'})
  try {
    await signIn(fresh, pair.base, false)
    const page = await fresh.newPage()
    await page.goto(pair.path)
    await waitForMarker(page, 'ALPHA')
    await waitForMarker(page, 'BETA')
    const reloaded = await readMarkdown(page)
    assert.equal(reloaded, edited)
    result.merge = { sameMarkdownInNewSession: true, noteId: pair.note.id, sha256: createHash('sha256').update(reloaded).digest('hex'), firstLine: reloaded.split('\n')[0] }
  } finally {
    await fresh.close()
  }
}

try {
  for (const [label, lines] of [['small', 55], ['large', 824]]) {
    const pairs = {}
    try {
      for (const variant of ['baseline','candidate']) pairs[variant] = await startPair(variant, lines, label)
      for (let trial = 1; trial <= 5; trial++) {
        for (const variant of ['baseline','candidate']) await observe(variant, pairs[variant], trial)
      }
      if (label === 'small') await merge(pairs.candidate)
    } finally {
      for (const pair of Object.values(pairs)) await Promise.all(pair.contexts.map(ctx => ctx.close()))
    }
  }
} finally {
  await browser.close()
  const json = JSON.stringify(result, null, 2)
  await mkdir(dirname(RESULT), { recursive: true })
  await writeFile(RESULT, json + '\n')
  console.log(json)
}
