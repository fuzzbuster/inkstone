import { expect, it } from 'vitest'
import { parseImportJson } from './import-json'

it('accepts Markdown content with escaped quotes and JSON delimiters', () => {
  const bundle = { notes: [{ content: '"' + '[{,::}]'.repeat(100) + '\\' }] }
  expect(parseImportJson(JSON.stringify(bundle))).toEqual(bundle)
})

it('rejects JSON above the import nesting and structural limits', () => {
  const nested = '['.repeat(65) + '0' + ']'.repeat(65)
  expect(() => parseImportJson(nested)).toThrow(RangeError)
  const dense = '[' + '0,'.repeat(500_000) + '0]'
  expect(() => parseImportJson(dense)).toThrow(RangeError)
})
