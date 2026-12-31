import { existsSync, realpathSync, statSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import type { ModelInput } from '../../shared/provider-types.ts'
import type { ExecutionLocation } from '../execution/types.ts'
import {
  publicSessionEntry,
  SESSION_FORMAT_VERSION,
  type SessionEntry,
  type SessionHeader,
} from './entries.ts'
import { renderSessionHtml } from './export-html.ts'

/** The current branch as JSONL lines (like pi's exportToJsonl): a header, then the entries re-chained. */
function branchJsonl(
  id: string,
  location: ExecutionLocation,
  entries: SessionEntry[],
  channel?: string,
  parentSession?: string,
): string {
  const header: SessionHeader = {
    type: 'session',
    version: SESSION_FORMAT_VERSION,
    id: id,
    timestamp: new Date().toISOString(),
    cwd: location.cwd,
    location,
    ...(channel ? { channel } : {}),
    ...(parentSession ? { parentSession } : {}),
  }
  const lines: object[] = [header]
  let parentId: string | null = null
  for (const entry of entries) {
    lines.push({ ...entry, parentId })
    parentId = entry.id
  }
  return lines.map((line) => `${JSON.stringify(line)}\n`).join('')
}

async function writeExport(
  id: string,
  cwd: string | undefined,
  path: string | undefined,
  extension: string,
  content: string,
): Promise<string> {
  const target = resolve(
    cwd ?? process.cwd(),
    path ??
      `vela-session-${id}-${new Date().toISOString().replace(/[:.]/g, '-')}.${extension}`,
  )
  await mkdir(dirname(target), { recursive: true })
  await writeFile(target, content, { mode: 0o600 })
  return target
}

/** Exports the current branch to one self-contained file. */
export function exportBranch(options: {
  id: string
  baseCwd?: string
  location: ExecutionLocation
  path?: string
  entries: SessionEntry[]
  name?: string
  model?: ModelInput
  channel?: string
  parentSession?: string
  format: 'jsonl' | 'html'
}): Promise<string> {
  const entries = options.entries.map(publicSessionEntry)
  const content =
    options.format === 'jsonl'
      ? branchJsonl(
          options.id,
          options.location,
          entries,
          options.channel,
          options.parentSession,
        )
      : renderSessionHtml({
          id: options.id,
          name: options.name,
          model: options.model,
          entries,
        })
  return writeExport(
    options.id,
    options.baseCwd,
    options.path,
    options.format,
    content,
  )
}

function canonicalPath(path: string): string {
  const abs = resolve(path)
  if (existsSync(abs)) return realpathSync(abs)
  const suffix: string[] = []
  let cur = abs
  while (!existsSync(cur)) {
    const parent = dirname(cur)
    if (parent === cur) return abs
    suffix.unshift(basename(cur))
    cur = parent
  }
  return join(realpathSync(cur), ...suffix)
}

export function assertSafeExportTarget(
  dbPath: string,
  baseCwd: string,
  outputPath: string | undefined,
): void {
  if (!outputPath) return
  const target = resolve(baseCwd, outputPath)
  const canonicalTarget = canonicalPath(target)
  const targetStat = existsSync(target) ? statSync(target) : undefined
  const protectedPaths = [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]
  for (const reserved of protectedPaths) {
    if (
      target === resolve(reserved) ||
      canonicalTarget === canonicalPath(reserved)
    ) {
      throw new Error(`Refusing to overwrite database file: ${target}`)
    }
    if (targetStat && existsSync(reserved)) {
      const reservedStat = statSync(reserved)
      if (
        targetStat.dev === reservedStat.dev &&
        targetStat.ino === reservedStat.ino
      ) {
        throw new Error(`Refusing to overwrite database file: ${target}`)
      }
    }
  }
}
