/**
 * Private atomic file I/O (`config.json` + `auth.json`), cross-process locking,
 * and built-in provider catalog for direct `~/.vela` Models configuration.
 * Strictly Electron-free.
 */

import { randomBytes, randomUUID } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { join } from 'node:path'
import type { ProviderApi } from '../../shared/bridge-settings.ts'

const LEGACY_CONFIG_FILES = [
  'settings.json',
  'models.json',
  'mcp.json',
] as const
const CONFIG_LOCK_TIMEOUT_MS = 10_000
const CONFIG_STALE_LOCK_MS = 30_000
const CONFIG_LOCK_RETRY_MS = 15
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4))

export const DIRECT_PROVIDER_APIS: readonly ProviderApi[] = [
  'openai-completions',
  'openai-responses',
  'anthropic-messages',
]

export type BuiltinProviderSpec = {
  api: ProviderApi
  baseUrl: string
  envKey: string
  models: Array<{ id: string; contextWindow?: number; reasoning?: boolean }>
}

export const BUILTIN_PROVIDERS: Readonly<Record<string, BuiltinProviderSpec>> =
  {
    anthropic: {
      api: 'anthropic-messages',
      baseUrl: 'https://api.anthropic.com/v1',
      envKey: 'ANTHROPIC_API_KEY',
      models: [
        { id: 'claude-opus-4-8', contextWindow: 200_000, reasoning: true },
        { id: 'claude-sonnet-4-6', contextWindow: 200_000, reasoning: true },
        { id: 'claude-haiku-4-5', contextWindow: 200_000, reasoning: true },
      ],
    },
    openai: {
      api: 'openai-responses',
      baseUrl: 'https://api.openai.com/v1',
      envKey: 'OPENAI_API_KEY',
      models: [
        { id: 'gpt-5.5', contextWindow: 400_000, reasoning: true },
        { id: 'gpt-5.4', contextWindow: 400_000, reasoning: true },
        { id: 'gpt-5-mini', contextWindow: 400_000, reasoning: true },
      ],
    },
    openrouter: {
      api: 'openai-completions',
      baseUrl: 'https://openrouter.ai/api/v1',
      envKey: 'OPENROUTER_API_KEY',
      models: [
        { id: 'moonshotai/kimi-k2.6', contextWindow: 256_000, reasoning: true },
        {
          id: 'anthropic/claude-sonnet-4-6',
          contextWindow: 200_000,
          reasoning: true,
        },
        { id: 'openai/gpt-5.4', contextWindow: 400_000, reasoning: true },
      ],
    },
    deepseek: {
      api: 'openai-responses',
      baseUrl: 'https://api.deepseek.com',
      envKey: 'DEEPSEEK_API_KEY',
      models: [
        { id: 'deepseek-v4-pro', contextWindow: 128_000, reasoning: true },
        { id: 'deepseek-flash', contextWindow: 128_000, reasoning: true },
        { id: 'deepseek-chat', contextWindow: 128_000, reasoning: false },
      ],
    },
  }

export type StoredCredential =
  | { type: 'api_key'; key: string }
  | { type: 'oauth'; access?: string; refresh?: string; [k: string]: unknown }

export type RawProviderEntry = {
  api?: string
  baseUrl?: string
  apiKey?: string
  models?: Array<{
    id?: string
    contextWindow?: number
    reasoning?: boolean
    [k: string]: unknown
  }>
  [k: string]: unknown
}

export function isPlainObject(
  value: unknown,
): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

export function interpolateEnv(
  raw: string,
  env: Record<string, string | undefined>,
): string {
  return raw.replace(
    /\$\$|\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
    (match, braced, bare) =>
      match === '$$' ? '$' : (env[braced ?? bare] ?? ''),
  )
}

function pureEnvVarName(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const match =
    /^\$(?:([A-Za-z_][A-Za-z0-9_]*)|\{([A-Za-z_][A-Za-z0-9_]*)\})$/.exec(raw)
  return match?.[1] ?? match?.[2]
}

function assertNoLegacyConfig(agentDir: string): void {
  if (existsSync(join(agentDir, 'config.json'))) return
  const found = LEGACY_CONFIG_FILES.filter((file) =>
    existsSync(join(agentDir, file)),
  )
  if (found.length > 0) {
    throw new Error(
      `${agentDir}: found legacy config file(s) (${found.join(', ')}) without config.json; migrate to config.json first.`,
    )
  }
}

function withLockSync<T>(
  dir: string,
  lockPath: string,
  fn: (assertOwned: () => void) => T,
): T {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
  const token = `${process.pid}:${randomUUID()}`
  const started = Date.now()
  for (;;) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600)
      try {
        writeSync(fd, token)
      } finally {
        closeSync(fd)
      }
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      try {
        if (Date.now() - statSync(lockPath).mtimeMs > CONFIG_STALE_LOCK_MS) {
          rmSync(lockPath, { force: true })
        }
      } catch {
        // Ignore concurrent unlock.
      }
      if (Date.now() - started > CONFIG_LOCK_TIMEOUT_MS) {
        throw new Error(
          `Timed out waiting for ${lockPath}; remove it if no other Vela process is modifying settings.`,
        )
      }
      Atomics.wait(SLEEP_BUF, 0, 0, CONFIG_LOCK_RETRY_MS)
    }
  }
  const assertOwned = () => {
    let holder: string | undefined
    try {
      holder = readFileSync(lockPath, 'utf8')
    } catch {
      // Missing lockfile means ownership was lost.
    }
    if (holder !== token) {
      throw new Error(`Lost ${lockPath} ownership before committing changes`)
    }
  }
  try {
    return fn(assertOwned)
  } finally {
    try {
      if (readFileSync(lockPath, 'utf8') === token) {
        rmSync(lockPath, { force: true })
      }
    } catch {
      // Ignore cleanup race.
    }
  }
}

function writePrivateJsonAtomic(
  dir: string,
  filePath: string,
  data: Record<string, unknown>,
  assertOwned: () => void,
): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
  const tmp = join(dir, `.direct-${randomBytes(10).toString('hex')}.tmp`)
  try {
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, {
      mode: 0o600,
      flag: 'wx',
    })
    chmodSync(tmp, 0o600)
    assertOwned()
    renameSync(tmp, filePath)
  } finally {
    rmSync(tmp, { force: true })
  }
}

function readJsonObjectFile(
  filePath: string,
  label: string,
): Record<string, unknown> {
  if (!existsSync(filePath)) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(filePath, 'utf8'))
  } catch (error) {
    throw new Error(
      `Invalid JSON in ${label} (${filePath}): ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`${label} (${filePath}) must contain a JSON object`)
  }
  return parsed
}

export function readRawConfig(agentDir: string): Record<string, unknown> {
  assertNoLegacyConfig(agentDir)
  return readJsonObjectFile(join(agentDir, 'config.json'), 'config.json')
}

export function readRawAuth(
  agentDir: string,
): Record<string, StoredCredential> {
  const raw = readJsonObjectFile(join(agentDir, 'auth.json'), 'auth.json')
  const out: Record<string, StoredCredential> = {}
  for (const [provider, cred] of Object.entries(raw)) {
    if (
      !isPlainObject(cred) ||
      (cred.type !== 'api_key' && cred.type !== 'oauth')
    ) {
      throw new Error(
        `auth.json: "${provider}" must be an object with type "api_key" or "oauth"`,
      )
    }
    out[provider] = cred as StoredCredential
  }
  return out
}

export function updateConfigJson(
  agentDir: string,
  updater: (current: Record<string, unknown>) => Record<string, unknown>,
): void {
  assertNoLegacyConfig(agentDir)
  const configPath = join(agentDir, 'config.json')
  withLockSync(agentDir, join(agentDir, 'config.json.lock'), (assertOwned) => {
    const current = readRawConfig(agentDir)
    const next = updater(current)
    writePrivateJsonAtomic(agentDir, configPath, next, assertOwned)
  })
}

export function updateAuthJson(
  agentDir: string,
  updater: (
    current: Record<string, StoredCredential>,
  ) => Record<string, StoredCredential>,
): void {
  const authPath = join(agentDir, 'auth.json')
  withLockSync(agentDir, join(agentDir, 'auth.json.lock'), (assertOwned) => {
    const current = readRawAuth(agentDir)
    const next = updater(current)
    writePrivateJsonAtomic(agentDir, authPath, next, assertOwned)
  })
}

export function mergeProviderModels(
  builtinModels: BuiltinProviderSpec['models'],
  customModels: RawProviderEntry['models'],
): Array<{ id: string; contextWindow?: number; reasoning?: boolean }> {
  const byId = new Map<
    string,
    { id: string; contextWindow?: number; reasoning?: boolean }
  >()
  for (const item of builtinModels) {
    byId.set(item.id, { ...item })
  }
  for (const item of customModels ?? []) {
    if (!item || typeof item.id !== 'string' || !item.id.trim()) continue
    const id = item.id.trim()
    const prev = byId.get(id)
    byId.set(id, {
      id,
      ...(item.contextWindow !== undefined
        ? { contextWindow: item.contextWindow }
        : prev?.contextWindow !== undefined
          ? { contextWindow: prev.contextWindow }
          : {}),
      ...(item.reasoning !== undefined
        ? { reasoning: item.reasoning }
        : prev?.reasoning !== undefined
          ? { reasoning: prev.reasoning }
          : {}),
    })
  }
  return [...byId.values()]
}

export function resolveCredentialSource(
  provider: string,
  entry: RawProviderEntry | undefined,
  builtin: BuiltinProviderSpec | undefined,
  auth: Record<string, StoredCredential>,
  env: Record<string, string | undefined>,
): { source?: string; secret?: string } {
  const cred = auth[provider]
  if (cred) {
    if (cred.type === 'oauth') {
      const token =
        typeof cred.access === 'string' && cred.access.trim()
          ? cred.access.trim()
          : undefined
      return {
        source: 'OAuth (auth.json)',
        ...(token ? { secret: token } : {}),
      }
    }
    if (typeof cred.key === 'string' && cred.key.trim()) {
      return { source: 'auth.json', secret: cred.key.trim() }
    }
  }
  if (typeof entry?.apiKey === 'string' && entry.apiKey.trim()) {
    const resolved = interpolateEnv(entry.apiKey, env).trim()
    if (resolved) {
      return {
        source: pureEnvVarName(entry.apiKey) ?? 'config.json',
        secret: resolved,
      }
    }
  }
  if (builtin?.envKey && env[builtin.envKey]?.trim()) {
    return { source: builtin.envKey, secret: env[builtin.envKey]!.trim() }
  }
  return {}
}
