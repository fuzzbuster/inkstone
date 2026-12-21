import { describe, expect, it } from 'vitest'
import { assertZipExpandedSize, createZip, openZip, readZip } from './zip'

const encoder = new TextEncoder()
const decoder = new TextDecoder()
const fixture = 'UEsDBBQAAAAIAC5dlV2+FUJiKgAAACoAAAAQAAAAbm90ZXMvd2VsY29tZS5tZFNWCE/NSc7PTeVyVCjOTczJUQByCopSi4tTUxSSEpOzSwsU8vJLUvW4AFBLAQIUAxQAAAAIAC5dlV2+FUJiKgAAACoAAAAQAAAAAAAAAAAAAACAAQAAAABub3Rlcy93ZWxjb21lLm1kUEsFBgAAAAABAAEAPgAAAFgAAAAAAA=='

describe('ZIP import', () => {
  it('reads the same stored files from a Blob and a byte array', async () => {
    const text = 'A note with \u6c49\u5b57'
    const data = encoder.encode(text)
    const bytes = createZip([{ path: 'notes/welcome.md', data }])
    const [entry] = await openZip(new Blob([bytes]))
    expect(entry?.path).toBe('notes/welcome.md')
    expect(entry?.byteLength).toBe(data.byteLength)
    expect(decoder.decode(await entry!.read(data.byteLength))).toBe(text)
    const [stored] = await readZip(bytes)
    expect(stored?.path).toBe('notes/welcome.md')
    expect(decoder.decode(stored!.data)).toBe(text)
  })

  it('reads a normal deflated note and enforces the requested entry limit', async () => {
    const bytes = Uint8Array.from(atob(fixture), (value) => value.charCodeAt(0))
    const [entry] = await openZip(new Blob([bytes]))
    expect(entry?.path).toBe('notes/welcome.md')
    await expect(entry?.read(12)).rejects.toThrow('ZIP entry is too large')
    expect(decoder.decode(await entry!.read(100))).toBe('# Welcome\nA small compressed backup note.\n')
  })

  it('bounds ZIP directory bytes and combined expanded size', async () => {
    const bytes = createZip([
      { path: 'manifest.json', data: encoder.encode('{}') },
      { path: 'notes/one.md', data: encoder.encode('one') },
    ])
    await expect(openZip(new Blob([bytes]), { maxDirectoryBytes: 46 })).rejects.toThrow('central directory')
    const entries = await openZip(new Blob([bytes]))
    expect(() => assertZipExpandedSize(entries, 4)).toThrow('Expanded ZIP data exceeds')
    expect(() => assertZipExpandedSize(entries, 5)).not.toThrow()
  })
})
