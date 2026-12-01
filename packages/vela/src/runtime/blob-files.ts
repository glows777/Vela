import { chmodSync, constants, existsSync, lstatSync, mkdirSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { basename, dirname, resolve } from 'node:path'

export const MAX_BLOB_BYTES = 20 * 1024 * 1024

function truncateUtf8Bytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  let out = ''
  let used = 0
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, 'utf8')
    if (used + chBytes > maxBytes) break
    out += ch
    used += chBytes
  }
  return out.trimEnd() || 'file'
}

export function sanitizeBlobFilename(name: string, maxBytes = 200): string {
  const leaf = basename(name.replaceAll('\\', '/')).trim()
  if (!leaf || leaf === '.' || leaf === '..') return 'file'
  let cleaned = ''
  let prevUnderscore = false
  for (const ch of leaf) {
    const code = ch.codePointAt(0) ?? 0
    const bad = code <= 0x1f || code === 0x7f || ch === '/' || ch === '\\'
    if (bad) {
      if (!prevUnderscore) {
        cleaned += '_'
        prevUnderscore = true
      }
    } else {
      cleaned += ch
      prevUnderscore = false
    }
  }
  return truncateUtf8Bytes(cleaned || 'file', maxBytes)
}

export function ensurePrivateDirSync(dir: string): void {
  const resolved = resolve(dir)
  if (existsSync(resolved)) {
    if (lstatSync(resolved).isSymbolicLink()) {
      throw new Error(`Blob root directory must not be a symlink: ${resolved}`)
    }
    return
  }
  const missing: string[] = []
  let cur = resolved
  while (!existsSync(cur)) {
    missing.push(cur)
    const parent = dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  mkdirSync(resolved, { recursive: true, mode: 0o700 })
  for (const created of missing) {
    if (lstatSync(created).isSymbolicLink()) {
      throw new Error(
        `Blob directory path must not traverse a symlink: ${created}`,
      )
    }
    chmodSync(created, 0o700)
  }
}

export async function readCanonicalHostBytes(
  path: string,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const stat = await handle.stat()
    if (!stat.isFile()) {
      throw new Error('Blob source is not a regular file')
    }
    if (stat.size > MAX_BLOB_BYTES) {
      throw new Error('Attachment exceeds the 20 MiB limit')
    }
    return await handle.readFile({ signal })
  } finally {
    await handle.close()
  }
}
