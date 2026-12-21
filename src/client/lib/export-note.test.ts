// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { readZip } from '@shared/zip'
import { exportNoteAsMarkdown } from './export-note'

vi.mock('./i18n', () => ({ t: (key: string, params?: { id: string }) => params?.id ?? key }))
vi.mock('./markdown/renderer', () => ({ renderMarkdown: vi.fn() }))
const id = '01m1r8923zajxnw9y0dhs6sy8j'
const privateUrl = `/api/files/${id}`
let downloaded: { name: string; blob: Blob } | undefined

beforeEach(() => {
  downloaded = undefined
  const url = 'blob:inkstone-export'
  const urls = new Map<string, Blob>()
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL(blob: Blob) {
      urls.set(url, blob)
      return url
    }
    static revokeObjectURL(value: string) {
      urls.delete(value)
    }
  })
  vi.stubGlobal('window', { location: new URL('https://inkstone.example') })
  vi.stubGlobal('document', {
    body: { appendChild: vi.fn() },
    createElement: () => ({
      href: '',
      download: '',
      click() {
        downloaded = { name: this.download, blob: urls.get(this.href)! }
      },
      remove() {},
    }),
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('downloads a ZIP with one copy of each referenced private attachment and portable Markdown', async () => {
  const bytes = Uint8Array.of(137, 80, 78, 71)
  const fetchFile = vi.fn().mockResolvedValue(new Response(bytes, {
    headers: { 'Content-Disposition': "inline; filename*=UTF-8''flower%20%281%29.png" },
  }))
  vi.stubGlobal('fetch', fetchFile)
  const external = `https://other.example${privateUrl}`
  const markdown = [
    '---', 'source: prototype', '---', '',
    `![name](<${privateUrl}> "title")`,
    `![absolute](${window.location.origin}${privateUrl})`,
    `![external](${external})`,
    '~~~', `![example](${privateUrl})`, '~~~',
    '~~~md-example', `![live example](${privateUrl})`, '~~~',
  ].join('\r\n')

  await exportNoteAsMarkdown({ title: 'Field notes', content: markdown })

  expect(downloaded?.name).toBe('Field notes.zip')
  expect(fetchFile).toHaveBeenCalledTimes(1)
  expect(fetchFile).toHaveBeenCalledWith(privateUrl, { credentials: 'same-origin', redirect: 'error' })
  const entries = await readZip(new Uint8Array(await downloaded!.blob.arrayBuffer()))
  const files = Object.fromEntries(entries.map(({ path, data }) => [path, data]))
  const path = `attachments/${id}-flower%20%281%29.png`
  expect(files[`attachments/${id}-flower (1).png`]).toEqual(bytes)
  const body = new TextDecoder().decode(files['Field notes.md'])
  expect(body).toContain(`![name](<${path}> "title")`)
  expect(body).toContain(`![absolute](${path})`)
  expect(body).toContain(`![external](${external})`)
  expect(body).toContain(`~~~\r\n![example](${privateUrl})\r\n~~~`)
  expect(body).toContain(`![live example](${path})`)
})

it('downloads Markdown directly when it has no local attachments', async () => {
  const source = '![image](https://example.org/flower.png)'
  await exportNoteAsMarkdown({ title: 'Field notes', content: source })
  expect(downloaded?.name).toBe('Field notes.md')
})

it('fails without downloading a partial archive when an attachment is missing', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 404 })))
  await expect(exportNoteAsMarkdown({ title: 'Field notes', content: `![image](${privateUrl})` })).rejects.toThrow(id)
  expect(downloaded).toBeUndefined()
})
