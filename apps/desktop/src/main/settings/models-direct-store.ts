/**
 * Private atomic file I/O (`config.json` + `auth.json`) and cross-process
 * locking for direct `~/.vela` Models configuration. Strictly Electron-free.
 */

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
import type {
  Credential,
  CredentialStore,
  OAuthCredential,
  OAuthLogin,
} from '@glows777/vela'
import { withPrivateFileLockSync } from '@glows777/vela/internal/shared/file-lock'
import { detectRotatedOAuth } from '@glows777/vela/internal/shared/oauth-rotation'
import type { ProviderApi } from '../../shared/bridge-settings.ts'

export { detectRotatedOAuth }

const OAUTH_MIN_VALIDITY_MS = 5 * 60 * 1000
const OAUTH_REFRESH_TIMEOUT_MS = 10_000

const LEGACY_CONFIG_FILES = [
  'settings.json',
  'models.json',
  'mcp.json',
] as const

export const DIRECT_PROVIDER_APIS: readonly ProviderApi[] = [
  'openai-completions',
  'openai-responses',
  'anthropic-messages',
]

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

export function readRawAuth(agentDir: string): Record<string, Credential> {
  const raw = readJsonObjectFile(join(agentDir, 'auth.json'), 'auth.json')
  const out: Record<string, Credential> = {}
  for (const [provider, cred] of Object.entries(raw)) {
    if (
      !isPlainObject(cred) ||
      (cred.type !== 'api_key' && cred.type !== 'oauth')
    ) {
      throw new Error(
        `auth.json: "${provider}" must be an object with type "api_key" or "oauth"`,
      )
    }
    out[provider] = cred as Credential
  }
  return out
}

export function updateConfigJson(
  agentDir: string,
  updater: (current: Record<string, unknown>) => Record<string, unknown>,
): void {
  assertNoLegacyConfig(agentDir)
  const configPath = join(agentDir, 'config.json')
  withPrivateFileLockSync(
    agentDir,
    join(agentDir, 'config.json.lock'),
    (assertOwned) => {
      const current = readRawConfig(agentDir)
      const next = updater(current)
      writePrivateJsonAtomic(agentDir, configPath, next, assertOwned)
    },
  )
}

export function updateAuthJson(
  agentDir: string,
  updater: (current: Record<string, Credential>) => Record<string, Credential>,
): void {
  const authPath = join(agentDir, 'auth.json')
  withPrivateFileLockSync(
    agentDir,
    join(agentDir, 'auth.json.lock'),
    (assertOwned) => {
      const current = readRawAuth(agentDir)
      const next = updater(current)
      writePrivateJsonAtomic(agentDir, authPath, next, assertOwned)
    },
  )
}

function oauthExpiresSoon(credential: OAuthCredential): boolean {
  return Date.now() + OAUTH_MIN_VALIDITY_MS >= credential.expires
}

export async function resolveDirectProviderCredential(
  store: CredentialStore,
  provider: string,
  oauth: OAuthLogin | undefined,
  options?: { strict?: boolean },
): Promise<Credential | undefined> {
  const stored = store.get(provider)
  if (stored?.type !== 'oauth' || !oauthExpiresSoon(stored)) return stored
  if (!oauth?.refresh) {
    if (options?.strict) {
      throw new Error(
        `The OAuth token for ${provider} has expired and the provider cannot refresh it; run /login ${provider} to sign in again`,
      )
    }
    return undefined
  }
  const refresh = oauth.refresh.bind(oauth)
  try {
    return await store.modify(provider, async (current) => {
      if (current?.type !== 'oauth' || !oauthExpiresSoon(current)) {
        return undefined
      }
      return refresh(current, AbortSignal.timeout(OAUTH_REFRESH_TIMEOUT_MS))
    })
  } catch (error) {
    if (options?.strict) {
      throw new Error(
        `Refreshing the OAuth token for ${provider} failed: ${error instanceof Error ? error.message : String(error)}. Run /login ${provider} to sign in again`,
        { cause: error },
      )
    }
    return undefined
  }
}
