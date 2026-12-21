type ReadingPosition = { top: number; max: number }
type EditorSelectionSnapshot = { key: string; anchor: number; head: number }

const DISCARDED_EDITOR_SELECTION_KEY = 'inkstone:discarded-editor-selection'
let discardedEditorSelection = loadDiscardedEditorSelection()

export function readingPositionKey(userId: string, noteId: string): string {
  return `inkstone:reading-position:${userId}:${noteId}`
}

export function captureReadingPosition(scroller: HTMLElement): ReadingPosition {
  return {
    top: scroller.scrollTop,
    max: Math.max(0, scroller.scrollHeight - scroller.clientHeight),
  }
}

export function restoreReadingPosition(scroller: HTMLElement, position: ReadingPosition): void {
  const max = Math.max(0, scroller.scrollHeight - scroller.clientHeight)
  if (!max) return
  const top = position.max > 0 && Math.abs(max - position.max) > position.max * 0.2
    ? position.top / position.max * max
    : position.top
  scroller.scrollTop = Math.min(max, Math.max(0, top))
}

export function readReadingPosition(key: string): ReadingPosition | null {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key) ?? 'null')
    if (!value || typeof value !== 'object') return null
    const { top, max } = value as Record<string, unknown>
    return typeof top === 'number' && Number.isFinite(top) && top >= 0 &&
      typeof max === 'number' && Number.isFinite(max) && max >= 0
      ? { top, max } : null
  } catch {
    return null
  }
}

export function writeReadingPosition(key: string, position: ReadingPosition): void {
  try {
    localStorage.setItem(key, JSON.stringify(position))
  } catch {
  }
}

export function writeDiscardedEditorSelection(selection: EditorSelectionSnapshot | null): void {
  try {
    if (selection) {
      sessionStorage.setItem(DISCARDED_EDITOR_SELECTION_KEY, JSON.stringify(selection))
      discardedEditorSelection = null
    } else if (!discardedEditorSelection) {
      sessionStorage.removeItem(DISCARDED_EDITOR_SELECTION_KEY)
    }
  } catch {
  }
}

export function takeDiscardedEditorSelection(key: string): EditorSelectionSnapshot | null {
  if (discardedEditorSelection?.key !== key) return null
  const selection = discardedEditorSelection
  discardedEditorSelection = null
  try {
    sessionStorage.removeItem(DISCARDED_EDITOR_SELECTION_KEY)
  } catch {
  }
  return selection
}

function loadDiscardedEditorSelection(): EditorSelectionSnapshot | null {
  try {
    const serialized = sessionStorage.getItem(DISCARDED_EDITOR_SELECTION_KEY)
    if (serialized === null) return null
    if (!('wasDiscarded' in document) || document.wasDiscarded !== true) {
      sessionStorage.removeItem(DISCARDED_EDITOR_SELECTION_KEY)
      return null
    }
    const value: unknown = JSON.parse(serialized)
    if (!value || typeof value !== 'object') return null
    const { key, anchor, head } = value as Record<string, unknown>
    return typeof key === 'string' &&
      typeof anchor === 'number' && Number.isSafeInteger(anchor) && anchor >= 0 &&
      typeof head === 'number' && Number.isSafeInteger(head) && head >= 0
      ? { key, anchor, head } : null
  } catch {
    return null
  }
}
