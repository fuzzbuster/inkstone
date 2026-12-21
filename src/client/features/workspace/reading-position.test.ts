import { afterEach, expect, it, vi } from 'vitest'

const storageKey = 'inkstone:discarded-editor-selection'

afterEach(() => {
  sessionStorage.removeItem(storageKey)
  Reflect.deleteProperty(document, 'wasDiscarded')
})

it('restores a valid selection exactly once and only for its account and note after discard', async () => {
  for (const discarded of [true, false]) {
    for (const anchor of [0, 1, 32, Number.MAX_SAFE_INTEGER]) {
      for (const head of [0, 1, 32]) {
        const selection = { key: 'account:note', anchor, head }
        sessionStorage.setItem(storageKey, JSON.stringify(selection))
        Object.defineProperty(document, 'wasDiscarded', { configurable: true, value: discarded })
        vi.resetModules()
        const { takeDiscardedEditorSelection } = await import('./reading-position')
        expect(takeDiscardedEditorSelection('another:note')).toBeNull()
        expect(takeDiscardedEditorSelection('account:another')).toBeNull()
        expect(takeDiscardedEditorSelection(selection.key)).toEqual(discarded ? selection : null)
        expect(takeDiscardedEditorSelection(selection.key)).toBeNull()
        expect(sessionStorage.getItem(storageKey)).toBeNull()
      }
    }
  }
})
