import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { withPrivateFileLockSync } from '../shared/file-lock.ts'
import { isPlainObject } from '../shared/interpolate.ts'
import { formatJsonParseError, parseConfig } from './schema.ts'

export const LEGACY_CONFIG_FILES = [
  'settings.json',
  'models.json',
  'mcp.json',
] as const

/**
 * Throws if `<dir>` contains legacy v0.8 config files (`settings.json`, `models.json`, `mcp.json`)
 * without `config.json`.
 */
export function assertNoLegacyConfigFiles(dir: string): void {
  const legacy = detectLegacyConfigFiles(dir)
  if (legacy.length > 0) {
    throw new Error(
      `${dir}: found legacy config file(s) (${legacy.join(', ')}) without config.json; v0.9 uses unified config.json (see docs/upgrading.md)`,
    )
  }
}

function withConfigLockSync<T>(
  agentDir: string,
  fn: (assertOwned: () => void) => T,
): T {
  return withPrivateFileLockSync(
    agentDir,
    join(agentDir, 'config.json.lock'),
    fn,
    {
      timeoutMessage: (lock) =>
        `Timed out waiting for ${lock}; if no other Vela is modifying config.json, delete it`,
      lostOwnershipMessage: (lock) =>
        `Lost ${lock} ownership before committing config.json update`,
    },
  )
}

function readRawConfigUnlocked(agentDir: string): Record<string, unknown> {
  assertNoLegacyConfigFiles(agentDir)
  const path = join(agentDir, 'config.json')
  if (!existsSync(path)) return {}
  const text = readFileSync(path, 'utf8')
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new Error(formatJsonParseError(path, text, error))
  }
  if (!isPlainObject(parsed))
    throw new Error(`${path} must contain a JSON object`)
  parseConfig(text, path)
  return parsed
}

function writeRawConfigUnlocked(
  agentDir: string,
  data: Record<string, unknown>,
  assertOwned: () => void,
): string {
  const serialized = `${JSON.stringify(data, null, 2)}\n`
  const path = join(agentDir, 'config.json')
  parseConfig(serialized, path)
  mkdirSync(agentDir, { recursive: true, mode: 0o700 })
  chmodSync(agentDir, 0o700)
  const temporary = join(
    agentDir,
    `.config-${randomBytes(12).toString('hex')}.tmp`,
  )
  try {
    writeFileSync(temporary, serialized, {
      mode: 0o600,
      flag: 'wx',
    })
    chmodSync(temporary, 0o600)
    assertOwned()
    renameSync(temporary, path)
  } finally {
    rmSync(temporary, { force: true })
  }
  return path
}

/** Read `<agentDir>/config.json` as an uninterpolated raw JSON object (empty object when missing). */
export function readRawConfigFile(agentDir: string): Record<string, unknown> {
  return readRawConfigUnlocked(agentDir)
}

/** Atomically write `<agentDir>/config.json` with `0700` dir and `0600` file permissions. */
export function writeRawConfigFile(
  agentDir: string,
  data: Record<string, unknown>,
): string {
  assertNoLegacyConfigFiles(agentDir)
  return withConfigLockSync(agentDir, (assertOwned) =>
    writeRawConfigUnlocked(agentDir, data, assertOwned),
  )
}

/** Read, transform, and atomically write `<agentDir>/config.json` under cross-process lock with `0600` permissions. */
export function updateConfigFile(
  agentDir: string,
  updater: (current: Record<string, unknown>) => Record<string, unknown>,
): string {
  assertNoLegacyConfigFiles(agentDir)
  return withConfigLockSync(agentDir, (assertOwned) => {
    const current = readRawConfigUnlocked(agentDir)
    const next = updater(current)
    return writeRawConfigUnlocked(agentDir, next, assertOwned)
  })
}

/**
 * When `<agentDir>/config.json` does not exist yet, checks whether legacy v0.8 config files
 * (`settings.json`, `models.json`, `mcp.json`) are present.
 */
function detectLegacyConfigFiles(agentDir: string): string[] {
  if (existsSync(join(agentDir, 'config.json'))) return []
  return LEGACY_CONFIG_FILES.filter((name) => existsSync(join(agentDir, name)))
}
