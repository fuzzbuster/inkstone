import { expect, it } from 'vitest'
import { LIMITS } from '../src/shared/constants'
import { assertContentSize } from '../src/worker/lib/request'

it('accepts the content boundary with room for metadata below the D1 row limit', () => {
  expect(LIMITS.contentMaxBytes).toBeLessThanOrEqual(2_000_000 - 64 * 1024)
  expect(() => assertContentSize('a'.repeat(LIMITS.contentMaxBytes))).not.toThrow()
  expect(() => assertContentSize('a'.repeat(LIMITS.contentMaxBytes + 1)))
    .toThrow('Note content exceeds the 1.9 MB limit')
})

it('rejects content by UTF-8 byte size rather than character count', () => {
  const content = '\u4E2D'.repeat(Math.floor(LIMITS.contentMaxBytes / 3) + 1)
  expect(content.length).toBeLessThan(LIMITS.contentMaxBytes)
  expect(() => assertContentSize(content)).toThrow()
})

it('agrees with Node byte counting around the D1 boundary across Unicode widths', () => {
  for (const glyph of ['x', '\u00e9', '\u4e2d', '\u{1f642}', '\ud800', 'e\u0301']) {
    const bytes = Buffer.byteLength(glyph)
    const prefix = glyph.repeat(Math.floor((LIMITS.contentMaxBytes - 4) / bytes))
    for (let delta = -2; delta <= 2; delta++) {
      const content = prefix + 'x'.repeat(LIMITS.contentMaxBytes + delta - Buffer.byteLength(prefix))
      const check = expect(() => assertContentSize(content))
      if (Buffer.byteLength(content) <= LIMITS.contentMaxBytes) check.not.toThrow()
      else check.toThrow()
    }
  }
})
