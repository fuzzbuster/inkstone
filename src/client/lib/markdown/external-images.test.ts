import { expect, it, vi } from 'vitest'
import { localizeExternalImages } from './external-images'

it('localizes Markdown and HTML images without changing links, code, comments, or concurrent edits', async () => {
  const image = 'https://example.org/a_(b).png'
  const broken = 'https://example.org/broken.png'
  const removed = 'https://example.org/removed.png'
  const added = 'https://example.org/added.png'
  const original = [
    '---', `example: "![front matter](${image})"`, '---', '',
    `![inline](${image} "title")`,
    '![reference][shared]',
    '[ordinary link][shared]',
    '',
    `[shared]: <${image}> "reference title"`,
    '',
    `<img alt="html" src="${image}">`,
    '',
    `\`![code](${image})\``,
    `%% ![hidden](${image}) %%`,
    '',
    '    ![indented code](' + image + ')',
    '',
    '<!-- <img src="' + image + '"> -->',
    '',
    '~~~md-example',
    `![example](<${image}>)`,
    '~~~',
    `![broken](${broken})`,
    `![removed](${removed})`,
  ].join('\r\n')
  let latest = original
  const download = vi.fn(async (url: string) => {
    if (url === broken) throw new Error('Download failed')
    if (url === removed) {
      latest = latest.replace(removed, added).replace('![inline]', '![edited concurrently]')
    }
    return '/api/files/local'
  })
  const result = await localizeExternalImages(original, download, {
    read: () => latest,
    write: (next) => { latest = next },
  })

  expect(download.mock.calls.map(([url]) => url)).toEqual([image, broken, removed])
  expect(result).toEqual({ replaced: 1, remaining: 2 })
  expect(latest).toBe(original
    .replace(`![inline](${image}`, '![edited concurrently](/api/files/local')
    .replace('![reference][shared]', '![reference](</api/files/local> "reference title")')
    .replace(`<img alt="html" src="${image}">`, '<img alt="html" src="/api/files/local">')
    .replace(`![example](<${image}>)`, '![example](</api/files/local>)')
    .replace(removed, added))
})
