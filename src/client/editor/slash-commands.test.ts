import { acceptCompletion, autocompletion, completionStatus, currentCompletions, startCompletion } from '@codemirror/autocomplete'
import { history, undo } from '@codemirror/commands'
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { initI18n, setLocaleAsync } from '../lib/i18n'
import { renderMarkdown } from '../lib/markdown/renderer'
import { slashCommandSource } from './slash-commands'

let view: EditorView
beforeAll(async () => {
  await initI18n()
  await setLocaleAsync('en-US', false)
})
afterEach(() => view?.destroy())

function editor(doc: string, position = doc.length) {
  view = new EditorView({
    state: EditorState.create({
      doc,
      selection: { anchor: position },
      extensions: [history(), markdown({ base: markdownLanguage }), autocompletion({ override: [slashCommandSource], interactionDelay: 0 })],
    }),
  })
  startCompletion(view)
}

describe('slash command completion', () => {
  it('lists block commands and filters by alias or translated label', async () => {
    editor('/')
    await vi.waitFor(() => expect(currentCompletions(view.state).map((item) => item.detail)).toContain('/table'))
    view.dispatch({ changes: { from: 1, insert: 'num' }, selection: { anchor: 4 }, userEvent: 'input.type' })
    await vi.waitFor(() => expect(currentCompletions(view.state).map((item) => item.detail)).toEqual(['/numbered-list']))
    view.dispatch({ changes: { from: 1, to: 4, insert: 'ordered' }, selection: { anchor: 8 }, userEvent: 'input.type' })
    await vi.waitFor(() => expect(currentCompletions(view.state).map((item) => item.detail)).toContain('/numbered-list'))
  })

  it('replaces the query with a Markdown divider even after a paragraph', async () => {
    editor('Paragraph\n/div')
    await vi.waitFor(() => expect(completionStatus(view.state)).toBe('active'))
    const option = currentCompletions(view.state).find((item) => item.detail === '/divider')!
    expect(option).toBeDefined()
    expect(acceptCompletion(view)).toBe(true)
    expect(view.state.doc.toString()).toBe('Paragraph\n\n***\n\n')
    expect(renderMarkdown(view.state.doc.toString()).html).toContain('<hr>')
    expect(undo(view)).toBe(true)
    expect(view.state.doc.toString()).toBe('Paragraph\n/div')
  })

  it.each([
    ['https://example.com', undefined],
    ['/usr/bin', undefined],
    ['/table existing text', 6],
    ['```text\n/table\n```', 14],
    ['    /table', undefined],
  ])('keeps literal slashes in %j out of block completion', async (doc, position) => {
    editor(doc, position)
    await vi.waitFor(() => expect(completionStatus(view.state)).toBeNull())
    expect(currentCompletions(view.state)).toEqual([])
  })
})
