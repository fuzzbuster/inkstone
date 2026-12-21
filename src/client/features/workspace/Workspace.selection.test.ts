import { EditorView } from '@codemirror/view'
import { act, createElement, Fragment, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { mergeSettings } from '@shared/constants'
import type { NoteSummary } from '@shared/types'

const note: NoteSummary = {
  id: 'selection-note', title: 'Caret recovery', excerpt: '', folderId: null, tags: [],
  isPinned: false, isStarred: false, isArchived: false, wordCount: 8, charCount: 43,
  rev: 1, position: 0, createdAt: 1, updatedAt: 1, deletedAt: null,
}

it.each([
  { scenario: 'discarded tab', discarded: true, grouped: false },
  { scenario: 'ordinary reload', discarded: false, grouped: false },
  { scenario: 'discarded tab with the same note in two panes', discarded: true, grouped: true },
])('preserves the expected editing selection after $scenario', async ({ discarded, grouped }) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query.startsWith('(min-width:'), addEventListener: vi.fn(), removeEventListener: vi.fn(),
  }))
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  Object.defineProperty(Range.prototype, 'getClientRects', { configurable: true, value: () => [] })
  Object.defineProperty(Range.prototype, 'getBoundingClientRect', { configurable: true, value: () => new DOMRect() })
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  const content = '# Caret recovery\n\nKeep the selection here.'
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const editor = (selector = grouped ? '[data-workspace-pane="secondary"] .cm-editor' : '.cm-editor') =>
    EditorView.findFromDOM(host.querySelector<HTMLElement>(selector)!)!

  async function renderWorkspace() {
    const [{ Workspace }, { useSession }, { useNotes }, { useUi }, { initI18n }] = await Promise.all([
      import('./Workspace'),
      import('../../store/session'),
      import('../../store/notes'),
      import('../../store/ui'),
      import('../../lib/i18n'),
    ])
    await initI18n()
    useSession.setState({
      user: {
        id: 'selection-user', login: 'selection-user', username: 'selection-user',
        name: 'Selection User', avatarUrl: '', role: 'owner', createdAt: 1,
      },
      settings: mergeSettings({ editor: { livePreview: false } }),
    })
    useNotes.setState({ notes: { [note.id]: note }, contents: { [note.id]: content } })
    useUi.setState({
      activeNoteId: note.id, outlineOpen: false, backlinksOpen: false,
      workspacePrimaryNoteId: grouped ? note.id : null,
      workspaceSecondaryNoteId: grouped ? note.id : null,
      activeWorkspacePane: grouped ? 'secondary' : 'primary',
    })
    const renderPane = (pane: 'primary' | 'secondary') =>
      createElement<NonNullable<Parameters<typeof Workspace>[0]>>(Workspace, { grouped, pane })
    const workspace = grouped
      ? createElement(Fragment, null, renderPane('primary'), renderPane('secondary'))
      : createElement(Workspace)
    await act(() => root.render(createElement(StrictMode, null, workspace)))
  }

  async function reloadWorkspace(wasDiscarded: boolean) {
    await act(() => root.render(null))
    vi.resetModules()
    hidden.mockReturnValue(false)
    Object.defineProperty(document, 'wasDiscarded', { configurable: true, value: wasDiscarded })
    await renderWorkspace()
  }

  try {
    await renderWorkspace()
    await act(() => {
      editor().focus()
      editor().dispatch({ selection: { anchor: 36, head: 27 } })
      hidden.mockReturnValue(true)
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await reloadWorkspace(discarded)
    const expected = discarded ? { anchor: 36, head: 27 } : { anchor: 0, head: 0 }
    expect(editor().state.selection.main).toMatchObject(expected)
    if (grouped) {
      expect(editor('[data-workspace-pane="primary"] .cm-editor').state.selection.main)
        .toMatchObject({ anchor: 0, head: 0 })
    }
    if (!discarded) {
      await reloadWorkspace(true)
      expect(editor().state.selection.main).toMatchObject({ anchor: 0, head: 0 })
    }
  } finally {
    await act(() => root.unmount())
    host.remove()
    Reflect.deleteProperty(document, 'wasDiscarded')
    Reflect.deleteProperty(Range.prototype, 'getClientRects')
    Reflect.deleteProperty(Range.prototype, 'getBoundingClientRect')
    sessionStorage.clear()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  }
})
