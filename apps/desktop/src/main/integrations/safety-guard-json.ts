/**
 * JSON config inspection and coexisting read/write helpers for Claude Code
 * (`~/.claude/settings.json`), Codex CLI (`~/.codex/hooks.json`), and
 * Antigravity (`~/.gemini/config/hooks.json`).
 */

import { readLocalBoundedNoFollow } from '../herdr/safe-fs.ts'
import { lstatSafe } from './intelligent-ui-skill-fs.ts'
import {
  assertSafeTargetFile,
  SAFETY_GUARD_SENTINEL,
  writeFileAtomicSafe,
} from './safety-guard-custom.ts'

export const MAX_SAFETY_GUARD_CONFIG_BYTES = 512 * 1024
const SAFETY_GUARD_HOOK_TIMEOUT_SECONDS = 5

export const isPlainRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

export const errMessage = (err: unknown): string =>
  err instanceof Error ? err.message : String(err)

const isSafetyGuardCommandEntry = (entry: unknown): boolean =>
  isPlainRecord(entry) &&
  typeof entry.command === 'string' &&
  entry.command.includes(SAFETY_GUARD_SENTINEL)

export const makePreToolUseGroup = (
  matcher: string,
  command: string,
): Record<string, unknown> => ({
  matcher,
  hooks: [
    {
      type: 'command',
      command,
      timeout: SAFETY_GUARD_HOOK_TIMEOUT_SECONDS,
    },
  ],
})

export function readJsonConfigFile(filePath: string, rootBoundary: string) {
  assertSafeTargetFile(filePath, rootBoundary)
  const info = lstatSafe(filePath)
  if (!info.ok || !info.stat) {
    return {
      existed: false,
      beforeText: '',
      parsed: undefined as unknown,
      existingMode: undefined as number | undefined,
    }
  }
  const beforeText = readLocalBoundedNoFollow(
    filePath,
    MAX_SAFETY_GUARD_CONFIG_BYTES,
    { rejectOversize: true },
  )
  if (beforeText === null) {
    throw new Error(`${filePath}: cannot safely read config file.`)
  }
  const existingMode = info.stat.mode & 0o777
  if (!beforeText.trim()) {
    return { existed: true, beforeText, parsed: undefined, existingMode }
  }
  try {
    return {
      existed: true,
      beforeText,
      parsed: JSON.parse(beforeText),
      existingMode,
    }
  } catch (error) {
    throw new Error(`${filePath} is not valid JSON: ${errMessage(error)}`)
  }
}

export function writeJsonFileAtomic(
  filePath: string,
  doc: Record<string, unknown>,
  mode: number,
  boundary: string,
  beforeText?: string,
): void {
  const text = `${JSON.stringify(doc, null, 2)}\n`
  if (beforeText === undefined || text !== beforeText) {
    writeFileAtomicSafe(filePath, text, mode, boundary)
  }
}

export function inspectClaudeOrCodexPreToolUse(
  rawDoc: unknown,
  filePath: string,
  expectedCommand: string,
) {
  if (rawDoc !== undefined && !isPlainRecord(rawDoc)) {
    throw new Error(`${filePath}: expected a JSON object at top level.`)
  }
  const root: Record<string, unknown> = rawDoc ? { ...rawDoc } : {}
  const rawHooks = root.hooks
  if (rawHooks !== undefined && !isPlainRecord(rawHooks)) {
    throw new Error(`${filePath}: expected "hooks" to be a JSON object.`)
  }
  const rawPre = rawHooks?.PreToolUse
  if (rawPre !== undefined && !Array.isArray(rawPre)) {
    throw new Error(`${filePath}: expected "hooks.PreToolUse" to be an array.`)
  }
  let foundCount = 0
  let exactGroups = 0
  for (const group of rawPre ?? []) {
    if (!isPlainRecord(group) || !Array.isArray(group.hooks)) continue
    const managedHooks = group.hooks.filter(isSafetyGuardCommandEntry)
    if (managedHooks.length === 0) continue
    foundCount += managedHooks.length
    const h = managedHooks[0]
    if (
      group.matcher === 'Bash' &&
      group.hooks.length === 1 &&
      managedHooks.length === 1 &&
      isPlainRecord(h) &&
      h.type === 'command' &&
      h.command === expectedCommand &&
      h.timeout === SAFETY_GUARD_HOOK_TIMEOUT_SECONDS
    ) {
      exactGroups++
    }
  }
  return {
    root,
    hooks: rawHooks,
    preToolUse: rawPre,
    foundCount,
    matchesExactly: foundCount === 1 && exactGroups === 1,
  }
}

export function filterOutSafetyGuardFromPreToolUse(list: unknown[]) {
  const preserved: unknown[] = []
  let removedAny = false
  for (const group of list) {
    if (!isPlainRecord(group) || !Array.isArray(group.hooks)) {
      preserved.push(group)
      continue
    }
    const keptHooks = group.hooks.filter(
      (entry) => !isSafetyGuardCommandEntry(entry),
    )
    if (keptHooks.length === group.hooks.length) {
      preserved.push(group)
    } else {
      removedAny = true
      if (keptHooks.length > 0) preserved.push({ ...group, hooks: keptHooks })
    }
  }
  return { preserved, removedAny }
}

export function isManagedAgyEntry(entry: unknown): boolean {
  return (
    isPlainRecord(entry) &&
    Array.isArray(entry.PreToolUse) &&
    entry.PreToolUse.some(
      (group) =>
        isPlainRecord(group) &&
        Array.isArray(group.hooks) &&
        group.hooks.some(isSafetyGuardCommandEntry),
    )
  )
}

/**
 * Matches exact Vela AGY hook shape while preserving an explicit user
 * `"enabled": boolean` override (e.g. `"enabled": false`).
 */
export function isExactAgyEntry(
  entry: unknown,
  expectedCommand: string,
): boolean {
  if (!isPlainRecord(entry)) return false
  const keys = Object.keys(entry)
  if (
    !keys.every((k) => k === 'PreToolUse' || k === 'enabled') ||
    ('enabled' in entry && typeof entry.enabled !== 'boolean') ||
    !Array.isArray(entry.PreToolUse) ||
    entry.PreToolUse.length !== 1
  ) {
    return false
  }
  const group = entry.PreToolUse[0]
  if (
    !isPlainRecord(group) ||
    group.matcher !== 'run_command' ||
    !Array.isArray(group.hooks) ||
    group.hooks.length !== 1
  ) {
    return false
  }
  const h = group.hooks[0]
  return (
    isPlainRecord(h) &&
    h.type === 'command' &&
    h.command === expectedCommand &&
    h.timeout === SAFETY_GUARD_HOOK_TIMEOUT_SECONDS
  )
}
