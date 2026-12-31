/**
 * Lightweight depth-1 JSON scanning helpers for salvaging metadata from
 * truncated head/tail slices of oversized (> hard cap) JSONL transcript lines.
 */

type DepthOneFields = {
  strings: Map<string, string>
  bools: Map<string, boolean>
  ints: Map<string, number>
  nulls: Set<string>
  objectSlices: Map<string, string>
  arraySlices: Map<string, string>
}

type SalvagedToolResult = {
  toolUseId: string
  isError?: boolean
  content: unknown
}

const ESCAPES: Record<string, string> = {
  n: '\n',
  r: '\r',
  t: '\t',
  '"': '"',
  '\\': '\\',
  '/': '/',
}
const ATOM_RE = /^(true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/
const INT_RE = /^-?\d+$/
const HEX4_RE = /^[0-9a-fA-F]{4}$/
const AGY_USAGE_KEYS = [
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
    if (next === 'u' && HEX4_RE.test(raw.slice(i + 1, i + 5))) {
      out += String.fromCharCode(Number.parseInt(raw.slice(i + 1, i + 5), 16))
      i += 4
    } else {
      out += next === 'u' ? '\\u' : (ESCAPES[next] ?? next)
    }
  }
  return out
}

function skipStr(text: string, q: number): number {
  for (let i = q + 1; i < text.length; i++) {
    if (text[i] === '\\') i += 1
    else if (text[i] === '"') return i
  }
  return -1
}

function skipWs(text: string, i: number): number {
  while (i < text.length && /\s/.test(text[i]!)) i += 1
  return i
}

function scanBalancedEnd(text: string, openIdx: number): number {
  let depth = 1
  let i = openIdx + 1
  while (i < text.length && depth > 0) {
    const c = text[i]
    if (c === '"') {
      const e = skipStr(text, i)
      if (e < 0) return -1
      i = e + 1
      continue
    }
    if (c === '{' || c === '[') depth += 1
    else if (c === '}' || c === ']') depth -= 1
    i += 1
  }
  return depth === 0 ? i : -1
}

/** Depth-1 JSON object scanner; nested keys never shadow top-level fields. */
export function scanDepthOneObject(text: string): DepthOneFields {
  const f: DepthOneFields = {
    strings: new Map(),
    bools: new Map(),
    ints: new Map(),
    nulls: new Set(),
    objectSlices: new Map(),
    arraySlices: new Map(),
  }
  let i = text.indexOf('{')
  if (i < 0) return f
  i += 1
  while (i < text.length) {
    i = skipWs(text, i)
    if (i >= text.length || text[i] === '}') break
    if (text[i] === ',') {
      i += 1
      continue
    }
    if (text[i] !== '"') break
    const keyEnd = skipStr(text, i)
    if (keyEnd < 0) break
    let key: string
    try {
      key = JSON.parse(text.slice(i, keyEnd + 1)) as string
    } catch {
      break
    }
    i = skipWs(text, keyEnd + 1)
    if (text[i] !== ':') break
    i = skipWs(text, i + 1)
    const ch = text[i]
    if (ch === '"') {
      const valEnd = skipStr(text, i)
      if (valEnd < 0) break
      try {
        const val = JSON.parse(text.slice(i, valEnd + 1))
        if (typeof val === 'string') f.strings.set(key, val)
      } catch {
        f.strings.set(key, decodeJsonFragment(text.slice(i + 1, valEnd)))
      }
      i = valEnd + 1
    } else if (ch === '{' || ch === '[') {
      ;(ch === '{' ? f.objectSlices : f.arraySlices).set(key, text.slice(i))
      const end = scanBalancedEnd(text, i)
      if (end < 0) return f
      i = end
    } else {
      const atom = ATOM_RE.exec(text.slice(i))?.[1]
      if (!atom) break
      if (atom === 'true' || atom === 'false') f.bools.set(key, atom === 'true')
      else if (atom === 'null') f.nulls.add(key)
      else if (INT_RE.test(atom)) {
        const n = Number.parseInt(atom, 10)
        if (Number.isSafeInteger(n)) f.ints.set(key, n)
      }
      i += atom.length
    }
  }
  return f
}

function forEachArrayObject(
  slice: string,
  visit: (elemSlice: string, complete: boolean) => void,
): void {
  let i = slice.indexOf('[')
  if (i < 0) return
  i += 1
  while (i < slice.length) {
    i = skipWs(slice, i)
    if (i >= slice.length || slice[i] === ']') break
    if (slice[i] === ',') {
      i += 1
      continue
    }
    if (slice[i] !== '{') break
    const end = scanBalancedEnd(slice, i)
    if (end < 0) {
      visit(slice.slice(i), false)
      return
    }
    visit(slice.slice(i, end), true)
    i = end
  }
}

export function extractContentToolCalls(
  contentSlice: string,
  matchTypes: ReadonlySet<string> | null,
): Array<{ id?: string; name: string }> {
  const calls: Array<{ id?: string; name: string }> = []
  forEachArrayObject(contentSlice, (elemSlice) => {
    const elem = scanDepthOneObject(elemSlice)
    const name = elem.strings.get('name')
    const type = elem.strings.get('type')
    if (name && (matchTypes === null || (type && matchTypes.has(type)))) {
      const id = elem.strings.get('id')
      calls.push({ ...(id ? { id } : {}), name })
    }
  })
  return calls
}

export function extractContentToolResults(
  contentSlice: string,
  tail: string,
  placeholder: string,
): SalvagedToolResult[] {
  const results: SalvagedToolResult[] = []
  forEachArrayObject(contentSlice, (elemSlice, complete) => {
    const elem = scanDepthOneObject(elemSlice)
    const toolUseId = elem.strings.get('tool_use_id')
    if (elem.strings.get('type') !== 'tool_result' || !toolUseId) return
    let content: unknown = placeholder
    if (complete) {
      try {
        const raw = (JSON.parse(elemSlice) as Record<string, unknown>)?.content
        if (raw !== undefined && JSON.stringify(raw).length <= 16_384)
          content = raw
      } catch {}
    }
    const isError = complete
      ? elem.bools.get('is_error')
      : (elem.bools.get('is_error') ?? matchTailBool(tail, 'is_error'))
    results.push({
      toolUseId,
      ...(isError === true ? { isError: true } : {}),
      content,
    })
  })
  return results
}

const matchTail = (tail: string, key: string, pat: string) =>
  new RegExp(`(?:^|[,{\\s])"${key}"\\s*:\\s*${pat}`).exec(tail)?.[1]

export function matchTailString(tail: string, key: string): string | undefined {
  const raw = matchTail(tail, key, '"((?:[^"\\\\]|\\\\.)*)"')
  if (!raw) return undefined
  try {
    const decoded: unknown = JSON.parse(`"${raw}"`)
    return typeof decoded === 'string' ? decoded : undefined
  } catch {
    return decodeJsonFragment(raw)
  }
}

export function matchTailBool(tail: string, key: string): boolean | undefined {
  const raw = matchTail(tail, key, '(true|false)\\b')
  return raw ? raw === 'true' : undefined
}

export function matchTailInt(tail: string, key: string): number | undefined {
  const raw = matchTail(tail, key, '(-?\\d+)\\b')
  const n = raw ? Number.parseInt(raw, 10) : Number.NaN
  return Number.isSafeInteger(n) ? n : undefined
}

export function extractTailObjectKeyStrings(
  tail: string,
  allowedKeys: ReadonlySet<string>,
): Map<string, string> {
  const out = new Map<string, string>()
  for (const k of allowedKeys) {
    const v = matchTailString(tail, k)
    if (v !== undefined) out.set(k, v)
  }
  return out
}

function parseSmallObj(
  slice: string | undefined,
  maxChars = 8_192,
): Record<string, unknown> | undefined {
  const start = slice ? slice.indexOf('{') : -1
  if (start < 0 || !slice) return undefined
  const end = scanBalancedEnd(slice, start)
  if (end < 0 || end - start > maxChars) return undefined
  try {
    const p: unknown = JSON.parse(slice.slice(start, end))
    return p && typeof p === 'object' && !Array.isArray(p)
      ? (p as Record<string, unknown>)
      : undefined
  } catch {
    return undefined
  }
}

function extractTailObj(tail: string, key: string) {
  const re = new RegExp(`(?:^|[,{\\s])"${key}"\\s*:\\s*\\{`, 'g')
  let last = -1
  for (let m = re.exec(tail); m; m = re.exec(tail))
    last = m.index + m[0].length - 1
  return last < 0 ? undefined : parseSmallObj(tail.slice(last), 4_096)
}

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
    parseSmallObj(msg?.objectSlices.get('usage')) ??
    extractTailObj(tail, 'usage')
  return {
    ...(model ? { model } : {}),
    ...(provider ? { provider } : {}),
    ...(usage ? { usage } : {}),
  }
}

export function extractAgyUsageFields(
  top: DepthOneFields,
  tail: string,
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const k of AGY_USAGE_KEYS) {
    const v = top.ints.get(k) ?? matchTailInt(tail, k)
    if (v !== undefined) out[k] = v
  }
  for (const k of ['usage', 'token_usage'] as const) {
    const obj =
      parseSmallObj(top.objectSlices.get(k)) ?? extractTailObj(tail, k)
    if (obj) out[k] = obj
  }
  return out
}
