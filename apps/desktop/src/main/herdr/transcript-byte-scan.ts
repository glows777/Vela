/**
 * Lightweight depth-1 JSON scanning helpers for salvaging metadata from
 * truncated head/tail slices of oversized (> hard cap) JSONL transcript lines.
 */

export type DepthOneFields = {
  strings: Map<string, string>
  bools: Map<string, boolean>
  ints: Map<string, number>
  nulls: Set<string>
  objectSlices: Map<string, string>
  arraySlices: Map<string, string>
}

export function decodeJsonFragment(raw: string): string {
  if (!raw.includes('\\')) return raw
  let out = ''
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!
    if (ch !== '\\' || i + 1 >= raw.length) {
      out += ch
      continue
    }
    const next = raw[++i]!
    switch (next) {
      case 'n':
        out += '\n'
        break
      case 'r':
        out += '\r'
        break
      case 't':
        out += '\t'
        break
      case '"':
        out += '"'
        break
      case '\\':
        out += '\\'
        break
      case '/':
        out += '/'
        break
      case 'u': {
        const hex = raw.slice(i + 1, i + 5)
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          out += String.fromCharCode(Number.parseInt(hex, 16))
          i += 4
        } else {
          out += '\\u'
        }
        break
      }
      default:
        out += next
        break
    }
  }
  return out
}

function skipJsonString(text: string, quoteIdx: number): number {
  let i = quoteIdx + 1
  while (i < text.length) {
    const ch = text[i]
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === '"') return i
    i += 1
  }
  return -1
}

function skipWhitespace(text: string, start: number): number {
  let i = start
  while (i < text.length && /\s/.test(text[i]!)) i += 1
  return i
}

/**
 * Depth-1 JSON object scanner for truncated line prefixes.
 * Never allows nested keys (e.g. `message.content[0].type` or `.id`) to shadow
 * top-level fields.
 */
export function scanDepthOneObject(text: string): DepthOneFields {
  const fields: DepthOneFields = {
    strings: new Map(),
    bools: new Map(),
    ints: new Map(),
    nulls: new Set(),
    objectSlices: new Map(),
    arraySlices: new Map(),
  }
  const start = text.indexOf('{')
  if (start < 0) return fields
  let i = start + 1
  while (i < text.length) {
    i = skipWhitespace(text, i)
    if (i >= text.length || text[i] === '}') break
    if (text[i] === ',') {
      i += 1
      continue
    }
    if (text[i] !== '"') break
    const keyEnd = skipJsonString(text, i)
    if (keyEnd < 0) break
    let key: string
    try {
      key = JSON.parse(text.slice(i, keyEnd + 1)) as string
    } catch {
      break
    }
    i = skipWhitespace(text, keyEnd + 1)
    if (text[i] !== ':') break
    i = skipWhitespace(text, i + 1)
    const ch = text[i]
    if (ch === '"') {
      const valEnd = skipJsonString(text, i)
      if (valEnd < 0) break
      try {
        const val = JSON.parse(text.slice(i, valEnd + 1))
        if (typeof val === 'string') fields.strings.set(key, val)
      } catch {
        fields.strings.set(key, decodeJsonFragment(text.slice(i + 1, valEnd)))
      }
      i = valEnd + 1
    } else if (ch === '{' || ch === '[') {
      if (ch === '{') fields.objectSlices.set(key, text.slice(i))
      else fields.arraySlices.set(key, text.slice(i))
      let depth = 1
      i += 1
      while (i < text.length && depth > 0) {
        const c = text[i]
        if (c === '"') {
          const sEnd = skipJsonString(text, i)
          if (sEnd < 0) return fields
          i = sEnd + 1
          continue
        }
        if (c === '{' || c === '[') depth += 1
        else if (c === '}' || c === ']') depth -= 1
        i += 1
      }
    } else {
      const atomMatch =
        /^(true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(
          text.slice(i),
        )
      if (!atomMatch) break
      const atom = atomMatch[1]!
      if (atom === 'true' || atom === 'false') {
        fields.bools.set(key, atom === 'true')
      } else if (atom === 'null') {
        fields.nulls.add(key)
      } else if (/^-?\d+$/.test(atom)) {
        const num = Number.parseInt(atom, 10)
        if (Number.isSafeInteger(num)) fields.ints.set(key, num)
      }
      i += atom.length
    }
  }
  return fields
}

function forEachArrayObjectSlice(
  contentSlice: string,
  visit: (elemSlice: string, complete: boolean) => void,
): void {
  const start = contentSlice.indexOf('[')
  if (start < 0) return
  let i = start + 1
  while (i < contentSlice.length) {
    i = skipWhitespace(contentSlice, i)
    if (i >= contentSlice.length || contentSlice[i] === ']') break
    if (contentSlice[i] === ',') {
      i += 1
      continue
    }
    if (contentSlice[i] !== '{') break
    const elemStart = i
    let depth = 1
    i += 1
    while (i < contentSlice.length && depth > 0) {
      const c = contentSlice[i]
      if (c === '"') {
        const sEnd = skipJsonString(contentSlice, i)
        if (sEnd < 0) {
          visit(contentSlice.slice(elemStart), false)
          return
        }
        i = sEnd + 1
        continue
      }
      if (c === '{' || c === '[') depth += 1
      else if (c === '}' || c === ']') depth -= 1
      i += 1
    }
    if (depth > 0) {
      visit(contentSlice.slice(elemStart), false)
      return
    }
    visit(contentSlice.slice(elemStart, i), true)
  }
}

/**
 * Extracts minimal tool-call metadata (`id`, `name`) from a possibly truncated
 * `message.content` array slice so parsers still register `pendingTools` and
 * attach the subsequent tool result.
 */
export function extractContentToolCalls(
  contentSlice: string,
  matchTypes: ReadonlySet<string> | null,
): Array<{ id?: string; name: string }> {
  const calls: Array<{ id?: string; name: string }> = []
  forEachArrayObjectSlice(contentSlice, (elemSlice) => {
    const elem = scanDepthOneObject(elemSlice)
    const elemType = elem.strings.get('type')
    const elemName = elem.strings.get('name')
    if (
      elemName &&
      (matchTypes === null || (elemType && matchTypes.has(elemType)))
    ) {
      const elemId = elem.strings.get('id')
      calls.push({ ...(elemId ? { id: elemId } : {}), name: elemName })
    }
  })
  return calls
}

export type SalvagedToolResult = {
  toolUseId: string
  isError?: boolean
  content: unknown
}

/**
 * Extracts all `tool_result` blocks from a possibly truncated Claude
 * `message.content` array slice. Reads `is_error` from `tail` strictly for the
 * truncated trailing element so completed sibling blocks keep their own status
 * and short content.
 */
export function extractContentToolResults(
  contentSlice: string,
  tail: string,
  placeholder: string,
): SalvagedToolResult[] {
  const results: SalvagedToolResult[] = []
  forEachArrayObjectSlice(contentSlice, (elemSlice, complete) => {
    const elem = scanDepthOneObject(elemSlice)
    if (elem.strings.get('type') !== 'tool_result') return
    const toolUseId = elem.strings.get('tool_use_id')
    if (!toolUseId) return
    if (complete) {
      let content: unknown = placeholder
      try {
        const parsed = JSON.parse(elemSlice) as Record<string, unknown>
        const rawContent = parsed?.content
        if (
          rawContent !== undefined &&
          JSON.stringify(rawContent).length <= 16_384
        ) {
          content = rawContent
        }
      } catch {
        // Keep placeholder when element JSON cannot be parsed cleanly.
      }
      const isError = elem.bools.get('is_error')
      results.push({
        toolUseId,
        ...(isError === true ? { isError: true } : {}),
        content,
      })
      return
    }
    const isError =
      elem.bools.get('is_error') ?? matchTailBool(tail, 'is_error')
    results.push({
      toolUseId,
      ...(isError === true ? { isError: true } : {}),
      content: placeholder,
    })
  })
  return results
}

export function matchTailString(tail: string, key: string): string | undefined {
  const re = new RegExp(`(?:^|[,{\\s])"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`)
  const match = re.exec(tail)
  if (!match?.[1]) return undefined
  try {
    const decoded: unknown = JSON.parse(`"${match[1]}"`)
    return typeof decoded === 'string' ? decoded : undefined
  } catch {
    return decodeJsonFragment(match[1])
  }
}

export function matchTailBool(tail: string, key: string): boolean | undefined {
  const re = new RegExp(`(?:^|[,{\\s])"${key}"\\s*:\\s*(true|false)\\b`)
  const match = re.exec(tail)
  return match?.[1] ? match[1] === 'true' : undefined
}

export function matchTailInt(tail: string, key: string): number | undefined {
  const re = new RegExp(`(?:^|[,{\\s])"${key}"\\s*:\\s*(-?\\d+)\\b`)
  const match = re.exec(tail)
  if (!match?.[1]) return undefined
  const num = Number.parseInt(match[1], 10)
  return Number.isSafeInteger(num) ? num : undefined
}

export function extractTailObjectKeyStrings(
  tail: string,
  allowedKeys: ReadonlySet<string>,
): Map<string, string> {
  const out = new Map<string, string>()
  for (const key of allowedKeys) {
    const val = matchTailString(tail, key)
    if (val !== undefined) out.set(key, val)
  }
  return out
}

function sliceBalancedJsonObject(
  text: string,
  braceStart: number,
): string | undefined {
  if (braceStart < 0 || text[braceStart] !== '{') return undefined
  let depth = 1
  let i = braceStart + 1
  while (i < text.length && depth > 0) {
    const c = text[i]
    if (c === '"') {
      const sEnd = skipJsonString(text, i)
      if (sEnd < 0) return undefined
      i = sEnd + 1
      continue
    }
    if (c === '{' || c === '[') depth += 1
    else if (c === '}' || c === ']') depth -= 1
    i += 1
  }
  return depth === 0 ? text.slice(braceStart, i) : undefined
}

/** Parses the first balanced `{...}` object starting in `slice` when valid and `<= maxChars`. */
function parseSmallJsonObject(
  slice: string | undefined,
  maxChars = 8_192,
): Record<string, unknown> | undefined {
  if (!slice) return undefined
  const braceStart = slice.indexOf('{')
  const balanced = sliceBalancedJsonObject(slice, braceStart)
  if (!balanced || balanced.length > maxChars) return undefined
  try {
    const parsed: unknown = JSON.parse(balanced)
    return parsed !== null &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined
  } catch {
    return undefined
  }
}

/** Extracts and parses the last complete `"<key>": {...}` object in `tail` when `<= maxChars`. */
function extractTailJsonObject(
  tail: string,
  key: string,
  maxChars = 4_096,
): Record<string, unknown> | undefined {
  const re = new RegExp(`(?:^|[,{\\s])"${key}"\\s*:\\s*\\{`, 'g')
  let lastBrace = -1
  for (let match = re.exec(tail); match; match = re.exec(tail)) {
    lastBrace = match.index + match[0].length - 1
  }
  if (lastBrace < 0) return undefined
  return parseSmallJsonObject(tail.slice(lastBrace), maxChars)
}

const AGY_USAGE_INT_KEYS = [
  'input_tokens',
  'cache_read_tokens',
  'output_tokens',
  'thinking_tokens',
  'reasoning_tokens',
  'cache_creation_input_tokens',
  'cached_tokens',
  'total_tokens',
  'context_window',
] as const

/** Extracts `model`, optional `provider`, and `usage` from a message head slice or tail. */
export function extractAssistantUsageMeta(
  msg: DepthOneFields | null,
  tail: string,
  includeProvider = false,
): Record<string, unknown> {
  const model = msg?.strings.get('model') ?? matchTailString(tail, 'model')
  const provider = includeProvider
    ? (msg?.strings.get('provider') ?? matchTailString(tail, 'provider'))
    : undefined
  const usage =
    parseSmallJsonObject(msg?.objectSlices.get('usage')) ??
    extractTailJsonObject(tail, 'usage')
  return {
    ...(model ? { model } : {}),
    ...(provider ? { provider } : {}),
    ...(usage ? { usage } : {}),
  }
}

/** Extracts top-level Agy numeric token counters and `usage`/`token_usage` objects from head or tail. */
export function extractAgyUsageFields(
  top: DepthOneFields,
  tail: string,
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const key of AGY_USAGE_INT_KEYS) {
    const val = top.ints.get(key) ?? matchTailInt(tail, key)
    if (val !== undefined) out[key] = val
  }
  for (const objKey of ['usage', 'token_usage'] as const) {
    const obj =
      parseSmallJsonObject(top.objectSlices.get(objKey)) ??
      extractTailJsonObject(tail, objKey)
    if (obj) out[objKey] = obj
  }
  return out
}
