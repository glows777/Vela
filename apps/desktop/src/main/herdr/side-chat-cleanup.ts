/**
 * Strict ownership-proven cleanup and atomic crash-recovery ledger for Herdr
 * side chat, delegating per-engine validation/execution to
 * `HerdrEngineAdapter.sideChatCleanup` (zero 5-engine switches).
 */

import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { getHerdrEngineAdapter } from './adapters/registry.ts'
import { UUID_RE } from './parsers/normalize.ts'
import type {
  CleanupExecFn,
  CleanupProofResult,
  OwnershipVerifyOptions,
  SideChatCleanupRecord,
} from './side-chat-io.ts'

export type {
  CleanupExecFn,
  CleanupProofResult,
  OwnershipVerifyOptions,
  SideChatCleanupRecord,
}

const LEDGER_FILENAME = 'herdr-side-questions.json'

function hasSafeId(id: string): boolean {
  return (
    Boolean(id) &&
    !id.includes('\0') &&
    !id.includes('/') &&
    !id.includes('\\') &&
    id !== '.' &&
    id !== '..'
  )
}

/** Verifies strict ownership proof before ANY local or remote side-chat deletion. */
export function verifyCleanupOwnership(
  record: SideChatCleanupRecord,
  options: OwnershipVerifyOptions = {},
): CleanupProofResult {
  if (!hasSafeId(record.id)) {
    return { ok: false, reason: 'Invalid side-chat cleanup identifier.' }
  }
  if (record.id.toLowerCase() === record.parentSessionId.toLowerCase()) {
    return { ok: false, reason: 'Refusing to delete parent session ID.' }
  }
  const cleanup = getHerdrEngineAdapter(record.kind)?.sideChatCleanup
  if (!cleanup) {
    return {
      ok: false,
      reason: `Unsupported side-chat cleanup kind: ${record.kind}`,
    }
  }
  if (cleanup.requireUuid && !UUID_RE.test(record.id)) {
    return {
      ok: false,
      reason: `Expected UUID for ${record.kind} cleanup, got: ${record.id}`,
    }
  }
  return cleanup.verifyOwnership(record, options)
}

/** Executes verified cleanup for one side-chat record. Returns true iff cleanup succeeded or already gone. */
export async function executeSideChatCleanup(
  record: SideChatCleanupRecord,
  execFn: CleanupExecFn,
  options: OwnershipVerifyOptions = {},
): Promise<boolean> {
  const proof = verifyCleanupOwnership(record, options)
  if (!proof.ok) return false
  if (proof.alreadyGone) return true
  const cleanup = getHerdrEngineAdapter(record.kind)?.sideChatCleanup
  return cleanup
    ? cleanup.executeCleanup(record, proof, execFn, options)
    : false
}

export const sideChatCleanupKey = (
  record: Pick<SideChatCleanupRecord, 'kind' | 'id' | 'machine'>,
): string => `${record.kind}:${record.machine ?? ''}:${record.id}`

function isCleanupRecord(value: unknown): value is SideChatCleanupRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const rec = value as Record<string, unknown>
  if (
    typeof rec.kind !== 'string' ||
    typeof rec.id !== 'string' ||
    typeof rec.parentSessionId !== 'string' ||
    (rec.machine !== null && typeof rec.machine !== 'string') ||
    typeof rec.sinceMs !== 'number' ||
    !Number.isFinite(rec.sinceMs)
  ) {
    return false
  }
  return (
    getHerdrEngineAdapter(rec.kind)?.sideChatCleanup?.isValidRecord(rec) ??
    false
  )
}

/** Atomic crash-recovery ledger (`<userDataDir>/herdr-side-questions.json`). */
export class SideChatLedger {
  private readonly filePath: string | null
  private entries = new Map<string, SideChatCleanupRecord>()
  private writeSeq = 0
  private loaded = false

  constructor(userDataDir?: string) {
    this.filePath = userDataDir ? path.join(userDataDir, LEDGER_FILENAME) : null
  }

  load(): SideChatCleanupRecord[] {
    if (!this.loaded) {
      this.loaded = true
      if (this.filePath) {
        try {
          const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as {
            entries?: unknown
          }
          if (Array.isArray(parsed?.entries)) {
            for (const item of parsed.entries) {
              if (isCleanupRecord(item)) {
                this.entries.set(sideChatCleanupKey(item), item)
              }
            }
          }
        } catch {
          // Missing or corrupt ledger starts clean; never block app boot.
        }
      }
    }
    return [...this.entries.values()]
  }

  record(entry: SideChatCleanupRecord): void {
    this.load()
    this.entries.set(sideChatCleanupKey(entry), entry)
    this.flush()
  }

  remove(entry: Pick<SideChatCleanupRecord, 'kind' | 'id' | 'machine'>): void {
    this.load()
    if (!this.entries.delete(sideChatCleanupKey(entry))) return
    this.flush()
  }

  private flush(): void {
    if (!this.filePath) return
    mkdirSync(path.dirname(this.filePath), { recursive: true })
    const tmpPath = `${this.filePath}.tmp.${process.pid}.${Date.now()}.${++this.writeSeq}`
    const payload = `${JSON.stringify({ version: 1, entries: [...this.entries.values()] }, null, 2)}\n`
    try {
      writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 })
      renameSync(tmpPath, this.filePath)
    } catch (error) {
      rmSync(tmpPath, { force: true })
      throw error
    }
  }
}
