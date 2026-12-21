import { pickedCompletion, type CompletionContext, type CompletionResult } from '@codemirror/autocomplete'
import type { StateCommand } from '@codemirror/state'
import { syntaxTree } from '@codemirror/language'
import { t } from '../lib/i18n'
import {
  insertAdvancedCodeBlock, insertCallout, insertCodeBlock, insertDetails, insertHorizontalRule,
  insertMathBlock, insertMermaid, insertTable, insertTabs, setHeading, toggleBulletList,
  toggleOrderedList, toggleQuote, toggleTaskList,
} from './commands'

interface SlashCommand {
  name: string
  label: () => string
  run: StateCommand
}

const commands: SlashCommand[] = [
  ...[1, 2, 3, 4, 5, 6].map((level) => ({
    name: `h${level}`, label: () => t('workspace.heading_value0', { value0: level }), run: setHeading(level),
  })),
  { name: 'bullet-list', label: () => t('common.unordered_list'), run: toggleBulletList },
  { name: 'numbered-list', label: () => t('common.ordered_list'), run: toggleOrderedList },
  { name: 'task-list', label: () => t('common.task_list'), run: toggleTaskList },
  { name: 'quote', label: () => t('common.quote'), run: toggleQuote },
  { name: 'table', label: () => t('workspace.table'), run: insertTable },
  { name: 'code', label: () => t('workspace.code_block'), run: insertCodeBlock },
  { name: 'advanced-code', label: () => t('workspace.enhanced_code_block'), run: insertAdvancedCodeBlock },
  { name: 'mermaid', label: () => t('workspace.mermaid_diagram'), run: insertMermaid },
  { name: 'math', label: () => t('workspace.block_math'), run: insertMathBlock },
  { name: 'callout', label: () => t('workspace.callout'), run: insertCallout },
  { name: 'details', label: () => t('workspace.details_block'), run: insertDetails },
  { name: 'tabs', label: () => t('common.tabs'), run: insertTabs },
  { name: 'divider', label: () => t('workspace.divider'), run: insertHorizontalRule },
]

export function slashCommandSource({ state, pos }: CompletionContext): CompletionResult | null {
  if (state.selection.ranges.length !== 1 || !state.selection.main.empty) return null
  const line = state.doc.lineAt(pos)
  const match = /^( {0,3})\/([\p{L}\p{M}\p{N}-]*)$/u.exec(line.text)
  if (!match || pos !== line.to) return null
  const indent = match[1]!
  const slash = line.from + indent.length
  const node = syntaxTree(state).resolveInner(slash, 1).cursor()
  do {
    if (['FencedCode', 'CodeBlock', 'InlineCode', 'HTMLBlock'].includes(node.name)) return null
  } while (node.parent())

  const query = match[2]!.toLowerCase()
  return {
    from: slash + 1,
    filter: false,
    options: commands.flatMap(({ name, label, run }, index) => {
      const title = label()
      if (!name.includes(query) && !title.toLowerCase().includes(query)) return []
      return [{
        label: title,
        detail: '/' + name,
        boost: -index,
        apply(view, completion, from, to) {
          const currentLine = view.state.doc.lineAt(from - 1)
          const separated = currentLine.number === 1 || !view.state.doc.line(currentLine.number - 1).text.trim()
          const prefix = separated ? indent : '\n' + indent
          const cleared = view.state.update({
            changes: { from: currentLine.from, to, insert: prefix },
            selection: { anchor: currentLine.from + prefix.length },
          })
          run({
            state: cleared.state,
            dispatch(tr) {
              view.dispatch({
                changes: cleared.changes.compose(tr.changes),
                selection: tr.newSelection,
                scrollIntoView: true,
                annotations: pickedCompletion.of(completion),
                userEvent: 'input.complete',
              })
            },
          })
        },
      }]
    }),
  }
}
