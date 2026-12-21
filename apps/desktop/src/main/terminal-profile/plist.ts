/**
 * Strictly read-only macOS plist reader using `/usr/bin/plutil` (`shell: false`),
 * with pure-TypeScript XML1 plist parsing fallback for plists containing `<date>`
 * or `<data>` (`NSKeyedArchiver` blobs in `com.apple.Terminal.plist` / iTerm2).
 */

import { execFile } from 'node:child_process'

const PLUTIL_BIN = '/usr/bin/plutil'
const PLUTIL_TIMEOUT_MS = 3_000
const PLUTIL_MAX_BUFFER = 8 * 1024 * 1024

export type PlistValue =
  | string
  | number
  | boolean
  | null
  | PlistValue[]
  | { [key: string]: PlistValue }

export type PlistFileReader = (filePath: string) => Promise<PlistValue | null>
export type PlistBufferDecoder = (buffer: Buffer) => Promise<PlistValue | null>

function decodeXmlEntities(text: string): string {
  return text.replace(
    /&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g,
    (match, entity: string) => {
      if (entity === 'amp') return '&'
      if (entity === 'lt') return '<'
      if (entity === 'gt') return '>'
      if (entity === 'quot') return '"'
      if (entity === 'apos') return "'"
      if (entity.startsWith('#x')) {
        const code = Number.parseInt(entity.slice(2), 16)
        return Number.isFinite(code) ? String.fromCodePoint(code) : match
      }
      if (entity.startsWith('#')) {
        const code = Number.parseInt(entity.slice(1), 10)
        return Number.isFinite(code) ? String.fromCodePoint(code) : match
      }
      return match
    },
  )
}

/**
 * Pure-TypeScript parser for canonical Apple XML1 plists emitted by `/usr/bin/plutil -convert xml1`.
 * Preserves `<data>` elements as whitespace-stripped base64 strings and `<date>` as ISO strings.
 */
export function parseXmlPlist(xml: string): PlistValue | null {
  const tokenRe =
    /<(\/?)(dict|array|key|string|integer|real|true|false|data|date)(?:\s[^>]*)?(\/?)>/g
  type Container =
    | { kind: 'dict'; value: Record<string, PlistValue>; pendingKey?: string }
    | { kind: 'array'; value: PlistValue[] }

  const stack: Container[] = []
  let root: PlistValue | null = null
  let scalarTag:
    | 'key'
    | 'string'
    | 'integer'
    | 'real'
    | 'data'
    | 'date'
    | null = null
  let scalarStart = 0

  const assignValue = (val: PlistValue) => {
    const top = stack.at(-1)
    if (!top) {
      root = val
      return
    }
    if (top.kind === 'array') {
      top.value.push(val)
    } else if (top.pendingKey !== undefined) {
      top.value[top.pendingKey] = val
      top.pendingKey = undefined
    }
  }

  for (const match of xml.matchAll(tokenRe)) {
    const isClose = match[1] === '/'
    const tag = match[2] as
      | 'dict'
      | 'array'
      | 'key'
      | 'string'
      | 'integer'
      | 'real'
      | 'true'
      | 'false'
      | 'data'
      | 'date'
    const isSelfClosing = match[3] === '/'
    const index = match.index ?? 0
    const end = index + match[0].length

    if (scalarTag !== null) {
      if (isClose && tag === scalarTag) {
        const rawText = xml.slice(scalarStart, index)
        const text = decodeXmlEntities(rawText)
        if (scalarTag === 'key') {
          const top = stack.at(-1)
          if (top?.kind === 'dict') top.pendingKey = text
        } else if (scalarTag === 'string' || scalarTag === 'date') {
          assignValue(text)
        } else if (scalarTag === 'data') {
          assignValue(text.replace(/\s+/g, ''))
        } else if (scalarTag === 'integer') {
          const parsed = Number.parseInt(text.trim(), 10)
          assignValue(Number.isFinite(parsed) ? parsed : 0)
        } else if (scalarTag === 'real') {
          const parsed = Number.parseFloat(text.trim())
          assignValue(Number.isFinite(parsed) ? parsed : 0)
        }
        scalarTag = null
      }
      continue
    }

    if (tag === 'true') {
      assignValue(true)
      continue
    }
    if (tag === 'false') {
      assignValue(false)
      continue
    }

    if (tag === 'dict' || tag === 'array') {
      if (isClose) {
        const finished = stack.pop()
        if (finished) assignValue(finished.value)
      } else if (isSelfClosing) {
        assignValue(tag === 'dict' ? {} : [])
      } else {
        stack.push(
          tag === 'dict'
            ? { kind: 'dict', value: {} }
            : { kind: 'array', value: [] },
        )
      }
      continue
    }

    if (isSelfClosing) {
      if (tag === 'key') {
        const top = stack.at(-1)
        if (top?.kind === 'dict') top.pendingKey = ''
      } else if (tag === 'string' || tag === 'data' || tag === 'date') {
        assignValue('')
      } else if (tag === 'integer' || tag === 'real') {
        assignValue(0)
      }
      continue
    }

    if (!isClose) {
      scalarTag = tag
      scalarStart = end
    }
  }

  return root
}

function runPlutil(
  args: readonly string[],
  stdin?: Buffer,
): Promise<string | null> {
  return new Promise((resolve) => {
    const child = execFile(
      PLUTIL_BIN,
      [...args],
      {
        shell: false,
        timeout: PLUTIL_TIMEOUT_MS,
        maxBuffer: PLUTIL_MAX_BUFFER,
      },
      (error, stdout) => {
        if (error) {
          resolve(null)
          return
        }
        resolve(stdout)
      },
    )
    if (stdin !== undefined && child.stdin) {
      child.stdin.on('error', () => {})
      child.stdin.end(stdin)
    }
  })
}

/**
 * Reads a macOS plist file safely via `/usr/bin/plutil -convert json -o -`, falling back
 * to `/usr/bin/plutil -convert xml1 -o -` when the plist contains `<date>` or `<data>`.
 */
export async function readMacPlistFile(
  filePath: string,
): Promise<PlistValue | null> {
  if (!filePath || filePath.includes('\0')) return null
  const jsonOut = await runPlutil(['-convert', 'json', '-o', '-', filePath])
  if (jsonOut !== null) {
    try {
      return JSON.parse(jsonOut) as PlistValue
    } catch {
      // Fall through to XML1 conversion.
    }
  }
  const xmlOut = await runPlutil(['-convert', 'xml1', '-o', '-', filePath])
  if (xmlOut === null) return null
  return parseXmlPlist(xmlOut)
}

/** Decodes an embedded binary plist buffer (e.g. `NSKeyedArchiver` blob) via `plutil` stdin. */
export async function decodeMacPlistBuffer(
  buffer: Buffer,
): Promise<PlistValue | null> {
  if (buffer.length === 0) return null
  const xmlOut = await runPlutil(['-convert', 'xml1', '-o', '-', '-'], buffer)
  if (xmlOut === null) return null
  return parseXmlPlist(xmlOut)
}

export function isPlistDict(
  value: PlistValue | undefined | null,
): value is { [key: string]: PlistValue } {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Resolves a `CF$UID` reference inside an `NSKeyedArchiver` `$objects` array. */
export function resolveKeyedArchiveUid(
  objects: readonly PlistValue[],
  ref: PlistValue | undefined,
): PlistValue | undefined {
  if (!isPlistDict(ref)) return ref
  const uid = ref.CF$UID
  if (typeof uid !== 'number' || !Number.isInteger(uid)) return ref
  if (uid < 0 || uid >= objects.length) return undefined
  return objects[uid]
}
