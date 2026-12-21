import { Annotation } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import { t } from '../lib/i18n'

export const tableCellChange = Annotation.define<number>()

interface CellSource {
  from: number
  to: number
  needsLeadingPipe: boolean
  needsTrailingPipe: boolean
}

function cellSource(line: string, column: number): CellSource | null {
  const first = line.length - line.trimStart().length
  const last = line.trimEnd().length
  const separators = [...line.matchAll(/(?<!\\)\|/g)].map((match) => match.index!)
  const hasLeadingPipe = separators[0] === first
  const hasTrailingPipe = separators.at(-1) === last - 1
  if (!hasLeadingPipe) separators.unshift(first - 1)
  if (!hasTrailingPipe) separators.push(last)
  const left = separators[column]
  const right = separators[column + 1]
  if (left === undefined || right === undefined) return null

  const slot = line.slice(left + 1, right)
  const value = slot.trim()
  const offset = value ? slot.indexOf(value) : Math.floor(slot.length / 2)
  const from = left + 1 + offset
  return {
    from, to: from + value.length,
    needsLeadingPipe: !hasLeadingPipe && column === 0,
    needsTrailingPipe: !hasTrailingPipe && column === separators.length - 2,
  }
}

export function editLiveTableCell(
  view: EditorView,
  host: HTMLElement,
  cell: HTMLTableCellElement,
  tableStart: number,
  tableEnd: number,
  refresh: () => void,
): boolean {
  const row = cell.parentElement as HTMLTableRowElement
  const lineNumber = tableStart + (row.rowIndex === 0 ? 1 : row.rowIndex + 2)
  if (lineNumber > tableEnd || lineNumber > view.state.doc.lines) return false
  const line = view.state.doc.line(lineNumber)
  const source = cellSource(line.text, cell.cellIndex)
  if (!source) return false

  const original = line.text.slice(source.from, source.to)
  let currentLine = line.text
  let value = original
  const input = document.createElement('input')
  input.className = 'cm-live-cell-input'
  input.type = 'text'
  input.value = original
  input.setAttribute('aria-label', t('editor.edit_table_cell', { row: row.rowIndex + 1, column: cell.cellIndex + 1 }))
  const previous = [...cell.childNodes]
  cell.replaceChildren(input)
  input.focus({ preventScroll: true })
  input.setSelectionRange(original.length, original.length)

  const update = (next: string) => {
    if (!host.isConnected || lineNumber > view.state.doc.lines) return
    const liveLine = view.state.doc.line(lineNumber)
    if (liveLine.text !== currentLine || value === next) return
    const after = line.text.slice(source.to)
    const suffix = next.endsWith('\\') && after.startsWith('|') ? ' ' + after : after
    let insert = line.text.slice(0, source.from) + next + suffix
    if (!next.trim()) {
      if (source.needsLeadingPipe) {
        const first = line.text.length - line.text.trimStart().length
        insert = insert.slice(0, first) + '| ' + insert.slice(first)
      }
      if (source.needsTrailingPipe) insert += ' |'
    }
    view.dispatch({
      changes: { from: liveLine.from, to: liveLine.to, insert },
      annotations: tableCellChange.of(tableStart),
      userEvent: 'input.type',
    })
    currentLine = insert
    value = next
  }

  input.addEventListener('input', () => update(input.value.replace(/(?<!\\)\|/g, '\\|')))
  input.addEventListener('blur', () => {
    if (value === original) cell.replaceChildren(...previous)
    else cell.textContent = value.replace(/\\\|/g, '|')
    queueMicrotask(() => {
      if (host.isConnected && !host.querySelector('.cm-live-cell-input:focus')) refresh()
    })
  }, { once: true })
  input.addEventListener('keydown', (event) => {
    if (event.isComposing) return
    if (event.key === 'Tab') {
      const table = cell.closest('table')!
      const cells = [...table.rows].flatMap((row) => [...row.cells])
      const next = cells[cells.indexOf(cell) + (event.shiftKey ? -1 : 1)]
      if (next && editLiveTableCell(view, host, next, tableStart, tableEnd, refresh)) event.preventDefault()
      return
    }
    if (!['Enter', 'Escape'].includes(event.key)) return
    event.preventDefault()
    if (event.key === 'Escape') update(original)
    input.blur()
  })
  return document.activeElement === input
}
