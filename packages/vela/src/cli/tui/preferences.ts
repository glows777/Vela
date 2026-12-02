import { randomUUID } from 'node:crypto'
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { isPlainObject } from '../../shared/interpolate.ts'

const PREFERENCES_FILE = 'cli-preferences.json'

export function readHideThinkingBlock(agentDir: string): boolean {
  const path = join(agentDir, PREFERENCES_FILE)
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
  let preferences: unknown
  try {
    preferences = JSON.parse(text)
  } catch {
    throw new Error(`${path} is not valid JSON`)
  }
  if (!isPlainObject(preferences))
    throw new Error(`${path} must be a JSON object`)
  const { hideThinkingBlock = false } = preferences
  if (typeof hideThinkingBlock !== 'boolean')
    throw new Error(`${path}: hideThinkingBlock must be true or false`)
  return hideThinkingBlock
}

// CLI-only display preferences stay outside the daemon's config watcher.
export function saveHideThinkingBlock(
  agentDir: string,
  hideThinkingBlock: boolean,
): void {
  const path = join(agentDir, PREFERENCES_FILE)
  mkdirSync(agentDir, { recursive: true, mode: 0o700 })
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    writeFileSync(
      temporary,
      `${JSON.stringify({ hideThinkingBlock }, null, 2)}\n`,
      {
        mode: 0o600,
        flag: 'wx',
      },
    )
    renameSync(temporary, path)
  } finally {
    rmSync(temporary, { force: true })
  }
}
