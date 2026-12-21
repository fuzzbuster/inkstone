const MAX_JSON_DEPTH = 64
const MAX_JSON_STRUCTURE = 500_000

export function assertImportJsonShape(text: string): void {
  let quoted = false
  let depth = 0
  let structure = 0
  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    if (quoted) {
      if (char === '\\') i++
      else if (char === '"') quoted = false
      continue
    }
    if (char === '"') {
      quoted = true
      continue
    }
    if (char === '[' || char === '{') depth++
    if (char === ']' || char === '}') depth--
    if (char === '[' || char === '{' || char === ',' || char === ':') structure++
    if (depth > MAX_JSON_DEPTH || structure > MAX_JSON_STRUCTURE) {
      throw new RangeError('The import JSON is too complex')
    }
  }
}

export function parseImportJson(text: string): unknown {
  assertImportJsonShape(text)
  return JSON.parse(text) as unknown
}
