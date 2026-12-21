import { markdownLanguage } from '@codemirror/lang-markdown'
import { unescapeAll } from 'markdown-it/lib/common/utils.mjs'
import { LIMITS } from '@shared/constants'
import { markdownBodyOffset } from '@shared/markdown-utils'
import { stripObsidianComments } from './obsidian-comments'

interface ImageReference {
  url: string
  from: number
  to: number
  format: (replacement: string) => string
}

interface LinkDefinition {
  url: string
  title: string
}

function remoteUrl(raw: string): string | null {
  const source = raw.startsWith('<') ? raw.slice(1, -1) : raw
  try {
    const url = new URL(unescapeAll(source))
    return url.protocol === 'https:' ? url.href : null
  } catch {
    return null
  }
}

function referenceKey(label: string): string {
  return label.trim().replace(/\s+/g, ' ').toLowerCase().toUpperCase()
}

export function externalImageReferences(source: string): ImageReference[] {
  const references: ImageReference[] = []
  const scan = (source: string, offset: number) => {
    const body = stripObsidianComments(source)
    const tree = markdownLanguage.parser.parse(body.replace(/\r(?=\n)/g, ' ').replace(/\r/g, '\n'))
    const definitions = new Map<string, LinkDefinition>()
    tree.iterate({ enter({ name, node }) {
      if (name !== 'LinkReference') return
      const nameNode = node.getChild('LinkLabel')
      const destination = node.getChild('URL')
      if (!nameNode || !destination) return
      const key = referenceKey(body.slice(nameNode.from + 1, nameNode.to - 1))
      if (definitions.has(key)) return
      const title = node.getChild('LinkTitle')
      definitions.set(key, {
        url: body.slice(destination.from, destination.to),
        title: title ? ` "${unescapeAll(body.slice(title.from + 1, title.to - 1)).replace(/[\\"]/g, '\\$&').replace(/\r?\n/g, ' ')}"` : '',
      })
    } })

    tree.iterate({ enter({ name, node, from, to }) {
      if (name === 'FencedCode') {
        const info = node.getChild('CodeInfo')
        const text = node.getChildren('CodeText')
        if (info && text.length && /^\s*(?:md-example|markdown-example)\b/.test(body.slice(info.from, info.to))) {
          const start = text[0]!.from
          const end = text.at(-1)!.to
          if (text.length === 1) scan(body.slice(start, end), offset + start)
        }
        return false
      }
      if (name === 'Image') {
        const destination = node.getChild('URL')
        if (destination) {
          const raw = body.slice(destination.from, destination.to)
          const url = remoteUrl(raw)
          if (url) references.push({
            url,
            from: offset + destination.from,
            to: offset + destination.to,
            format: (replacement) => raw.startsWith('<') ? `<${replacement}>` : replacement,
          })
        } else {
          const closing = node.getChildren('LinkMark')[1]
          if (!closing) return false
          const label = node.getChild('LinkLabel')
          const key = referenceKey(label && label.to - label.from > 2
            ? body.slice(label.from + 1, label.to - 1)
            : body.slice(from + 2, closing.from))
          const definition = definitions.get(key)
          const url = definition && remoteUrl(definition.url)
          if (definition && url) references.push({
            url,
            from: offset + closing.to,
            to: offset + to,
            format: (replacement) => `(<${replacement}>${definition.title})`,
          })
        }
        return false
      }

      if (name === 'HTMLTag' || name === 'HTMLBlock') {
        const html = body.slice(from, to)
        for (const match of html.matchAll(/<!--[^]*?(?:-->|$)|<(script|style|textarea|pre)\b(?:[^"'<>]|"[^"]*"|'[^']*')*>[^]*?(?:<\/\1\s*>|$)|<([a-z][a-z0-9-]*)\b((?:[^"'<>]|"[^"]*"|'[^']*')*)>/gi)) {
          if (match[2]?.toLowerCase() !== 'img') continue
          const source = match[3]!
          for (const attr of source.matchAll(/([^\s"'=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gd)) {
            if (attr[1]!.toLowerCase() !== 'src') continue
            const value = attr[2] ?? attr[3] ?? attr[4]
            const range = attr.indices?.[2] ?? attr.indices?.[3] ?? attr.indices?.[4]
            const url = value && remoteUrl(value)
            if (!range || !url) break
            const start = offset + from + match.index! + 1 + match[2].length
            references.push({
              url,
              from: start + range[0],
              to: start + range[1],
              format: (replacement) => replacement,
            })
            break
          }
        }
      }
    } })
  }

  const bodyOffset = markdownBodyOffset(source)
  scan(source.slice(bodyOffset), bodyOffset)
  return references.sort((a, b) => a.from - b.from)
}

export function replaceLocalizedImages(source: string, replacements: ReadonlyMap<string, string>): {
  content: string
  replaced: number
} {
  let content = ''
  let cursor = 0
  const replaced = new Set<string>()
  for (const reference of externalImageReferences(source)) {
    const next = replacements.get(reference.url)
    if (next === undefined) continue
    content += source.slice(cursor, reference.from) + reference.format(next)
    cursor = reference.to
    replaced.add(reference.url)
  }
  return { content: content + source.slice(cursor), replaced: replaced.size }
}

const IMAGES_PER_ACTION = 12

export async function localizeExternalImages(
  source: string,
  download: (url: string) => Promise<string>,
  current: { read: () => string | undefined; write: (content: string) => void },
): Promise<{ replaced: number; remaining: number }> {
  const urls = [...new Set(externalImageReferences(source).map(({ url }) => url))]
  const replacements = new Map<string, string>()
  for (const url of urls.slice(0, IMAGES_PER_ACTION)) {
    try {
      replacements.set(url, await download(url))
    } catch {
    }
  }
  const latest = current.read()
  if (latest === undefined || !replacements.size) return { replaced: 0, remaining: urls.length }

  const { content, replaced } = replaceLocalizedImages(latest, replacements)
  if (!replaced || new TextEncoder().encode(content).byteLength > LIMITS.contentMaxBytes) {
    return { replaced: 0, remaining: urls.length }
  }
  current.write(content)
  return { replaced, remaining: urls.length - replaced }
}
