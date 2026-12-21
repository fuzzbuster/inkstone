import { describe, expect, it } from 'vitest'
import { renderMarkdown, renderMarkdownBlocks } from './renderer'

const punctuationExamples = [
  ['**(a)**1', '<strong>(a)</strong>1'],
  ['a**"b"**', 'a<strong>"b"</strong>'],
  ['a**$123**', 'a<strong>$123</strong>'],
]

describe('bold text next to punctuation', () => {
  it.each(punctuationExamples)('renders %s in preview and live editing', (source, expected) => {
    expect(renderMarkdown(source).html).toContain(expected)
    expect(renderMarkdownBlocks(source).blocks[0]?.html).toContain(expected)
  })

  it('keeps consecutive punctuation examples from pairing across lines', () => {
    const source = punctuationExamples.map(([input]) => input).join('\n')
    expect(renderMarkdown(source).html).toContain(punctuationExamples.map(([, expected]) => expected).join('\n'))
  })

  it.each([
    ['a*"b"*', 'a*"b"*'],
    ['a***"b"***', 'a***"b"***'],
    ['a** b **c', 'a** b **c'],
    ['a\\**"b"**', 'a**"b"**'],
    ['`a**"b"**`', '<code>a**"b"**</code>'],
    ['**bold and *italic***', '<strong>bold and <em>italic</em></strong>'],
    ['[a**"b"**](https://example.com)', '<strong>"b"</strong>'],
  ])('keeps inline parsing for %s scoped to Markdown delimiters', (source, expected) => {
    expect(renderMarkdown(source).html).toContain(expected)
  })
})
