/**
 * Live subscription quotas aggregator for `agy`, `codex`, and optional native
 * Anthropic OAuth `claude` accounts.
 *
 * Strictly Electron-free, gracefully omits unavailable/unconfigured sources
 * without errors, and caches CLI / OAuth probes with bounded TTLs.
 */

import { execFile } from 'node:child_process'
import {
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { UsageQuotaCard, UsageQuotasResponse } from '../../shared/usage.ts'
import {
  parseAgyUsageOutput,
  parseClaudeOAuthUsagePayload,
  parseCodexRateLimitsFromLines,
} from './quotas-parsers.ts'

export {
  parseAgyUsageOutput,
  parseClaudeOAuthUsagePayload,
  parseCodexRateLimitsFromLines,
}

const AGY_CACHE_TTL_MS = 2 * 60 * 1000
const AGY_TIMEOUT_MS = 10_000
const CLAUDE_CACHE_TTL_MS = 5 * 60 * 1000
const CLAUDE_TIMEOUT_MS = 4_000
const CODEX_TAIL_BYTES = 512 * 1024
const CODEX_MAX_FILES_TO_CHECK = 8
const CLAUDE_OAUTH_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage'

type QuotaExecFileFn = (
  file: string,
  args: readonly string[],
  options: { env: Record<string, string | undefined>; timeout: number },
) => Promise<{ stdout: string; stderr: string }>

export type UsageQuotasServiceOptions = {
  homeDir?: string
  env?: Record<string, string | undefined>
  execFileFn?: QuotaExecFileFn
  fetchFn?: typeof fetch
  now?: () => number
}

function defaultExecFile(
  file: string,
  args: readonly string[],
  options: { env: Record<string, string | undefined>; timeout: number },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      {
        env: options.env as NodeJS.ProcessEnv,
        timeout: options.timeout,
        maxBuffer: 512 * 1024,
      },
      (error, stdout, stderr) => {
        if (error) reject(error)
        else resolve({ stdout: String(stdout), stderr: String(stderr) })
      },
    )
  })
}

function collectRecentCodexFiles(
  homeDir: string,
): Array<{ path: string; mtimeMs: number; size: number }> {
  const found: Array<{ path: string; mtimeMs: number; size: number }> = []
  const walk = (dir: string, depth = 0) => {
    if (depth > 6) return
    let entries: string[]
    try {
      entries = readdirSync(dir)
    } catch {
      return
    }
    for (const name of entries) {
      const full = join(dir, name)
      let st: ReturnType<typeof lstatSync>
      try {
        st = lstatSync(full)
      } catch {
        continue
      }
      if (st.isSymbolicLink()) continue
      if (st.isDirectory()) walk(full, depth + 1)
      else if (st.isFile() && name.endsWith('.jsonl') && st.size > 0) {
        found.push({ path: full, mtimeMs: st.mtimeMs, size: st.size })
      }
    }
  }
  walk(join(homeDir, '.codex', 'sessions'))
  found.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return found.slice(0, CODEX_MAX_FILES_TO_CHECK)
}

function readTailLines(filePath: string, size: number): string[] {
  const start = Math.max(0, size - CODEX_TAIL_BYTES)
  const length = size - start
  if (length <= 0) return []
  const fd = openSync(filePath, 'r')
  try {
    const buf = Buffer.allocUnsafe(length)
    let offset = 0
    while (offset < length) {
      const n = readSync(fd, buf, offset, length - offset, start + offset)
      if (n <= 0) break
      offset += n
    }
    let text = buf.subarray(0, offset).toString('utf8')
    if (start > 0) {
      const firstNl = text.indexOf('\n')
      if (firstNl >= 0) text = text.slice(firstNl + 1)
    }
    return text.split(/\r?\n/)
  } finally {
    closeSync(fd)
  }
}

function hasCustomAnthropicBaseUrl(
  homeDir: string,
  env: Record<string, string | undefined>,
): boolean {
  const checkUrl = (raw: unknown): boolean => {
    if (typeof raw !== 'string' || !raw.trim()) return false
    try {
      return new URL(raw.trim()).hostname.toLowerCase() !== 'api.anthropic.com'
    } catch {
      return true
    }
  }
  if (checkUrl(env.ANTHROPIC_BASE_URL)) return true
  for (const name of ['settings.local.json', 'settings.json']) {
    const settingsPath = join(homeDir, '.claude', name)
    if (!existsSync(settingsPath)) continue
    try {
      const parsed = JSON.parse(readFileSync(settingsPath, 'utf8')) as {
        env?: Record<string, unknown>
      }
      if (checkUrl(parsed?.env?.ANTHROPIC_BASE_URL)) return true
    } catch {
      // Ignore unreadable settings file and keep checking.
    }
  }
  return false
}

function readNativeClaudeOAuthToken(
  homeDir: string,
  nowMs: number,
): string | null {
  const credPath = join(homeDir, '.claude', '.credentials.json')
  if (!existsSync(credPath)) return null
  try {
    const parsed = JSON.parse(readFileSync(credPath, 'utf8')) as {
      claudeAiOauth?: { accessToken?: unknown; expiresAt?: unknown }
    }
    const oauth = parsed?.claudeAiOauth
    if (
      !oauth ||
      typeof oauth.accessToken !== 'string' ||
      !oauth.accessToken.trim()
    ) {
      return null
    }
    if (
      typeof oauth.expiresAt === 'number' &&
      Number.isFinite(oauth.expiresAt) &&
      oauth.expiresAt <= nowMs
    ) {
      return null
    }
    return oauth.accessToken.trim()
  } catch {
    return null
  }
}

export class UsageQuotasService {
  private readonly homeDir: string
  private readonly env: Record<string, string | undefined>
  private readonly execFileFn: QuotaExecFileFn
  private readonly fetchFn: typeof fetch
  private readonly now: () => number

  private agyCache: {
    fetchedAtMs: number
    card: UsageQuotaCard | null
  } | null = null
  private agyInFlight: Promise<UsageQuotaCard | null> | null = null
  private claudeCache: {
    fetchedAtMs: number
    card: UsageQuotaCard | null
  } | null = null
  private claudeInFlight: Promise<UsageQuotaCard | null> | null = null

  constructor(options?: UsageQuotasServiceOptions) {
    this.homeDir = options?.homeDir ?? homedir()
    this.env = options?.env ?? process.env
    this.execFileFn = options?.execFileFn ?? defaultExecFile
    this.fetchFn = options?.fetchFn ?? fetch
    this.now = options?.now ?? Date.now
  }

  async getQuotas(options?: { force?: boolean }): Promise<UsageQuotasResponse> {
    const force = options?.force === true
    const fetchedAtMs = Math.trunc(this.now())
    const [agyCard, codexCard, claudeCard] = await Promise.all([
      this.fetchAgyQuota(force),
      Promise.resolve(this.readCodexQuota()),
      this.fetchClaudeQuota(force),
    ])
    const cards: UsageQuotaCard[] = []
    if (agyCard) cards.push(agyCard)
    if (codexCard) cards.push(codexCard)
    if (claudeCard) cards.push(claudeCard)
    return { fetchedAtMs, cards }
  }

  private async fetchAgyQuota(force: boolean): Promise<UsageQuotaCard | null> {
    const nowMs = this.now()
    if (
      !force &&
      this.agyCache &&
      nowMs - this.agyCache.fetchedAtMs < AGY_CACHE_TTL_MS
    ) {
      return this.agyCache.card
    }
    if (this.agyInFlight) return this.agyInFlight
    const run = (async () => {
      try {
        const { stdout } = await this.execFileFn('agy', ['usage'], {
          env: { ...this.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
          timeout: AGY_TIMEOUT_MS,
        })
        const card = parseAgyUsageOutput(stdout, this.now())
        this.agyCache = { fetchedAtMs: this.now(), card }
        return card
      } catch {
        this.agyCache = { fetchedAtMs: this.now(), card: null }
        return null
      } finally {
        this.agyInFlight = null
      }
    })()
    this.agyInFlight = run
    return run
  }

  private readCodexQuota(): UsageQuotaCard | null {
    const nowMs = this.now()
    for (const file of collectRecentCodexFiles(this.homeDir)) {
      try {
        const card = parseCodexRateLimitsFromLines(
          readTailLines(file.path, file.size),
          nowMs,
        )
        if (card) return card
      } catch {
        // Continue to next recent session file.
      }
    }
    return null
  }

  private async fetchClaudeQuota(
    force: boolean,
  ): Promise<UsageQuotaCard | null> {
    const nowMs = this.now()
    if (
      !force &&
      this.claudeCache &&
      nowMs - this.claudeCache.fetchedAtMs < CLAUDE_CACHE_TTL_MS
    ) {
      return this.claudeCache.card
    }
    if (hasCustomAnthropicBaseUrl(this.homeDir, this.env)) {
      this.claudeCache = { fetchedAtMs: nowMs, card: null }
      return null
    }
    const token = readNativeClaudeOAuthToken(this.homeDir, nowMs)
    if (!token) {
      this.claudeCache = { fetchedAtMs: nowMs, card: null }
      return null
    }
    if (this.claudeInFlight) return this.claudeInFlight
    const run = (async () => {
      try {
        const res = await this.fetchFn(CLAUDE_OAUTH_USAGE_URL, {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${token}`,
            'anthropic-beta': 'oauth-2025-04-20',
            Accept: 'application/json',
          },
          signal: AbortSignal.timeout(CLAUDE_TIMEOUT_MS),
        })
        if (!res.ok) {
          this.claudeCache = { fetchedAtMs: this.now(), card: null }
          return null
        }
        const card = parseClaudeOAuthUsagePayload(await res.json(), this.now())
        this.claudeCache = { fetchedAtMs: this.now(), card }
        return card
      } catch {
        this.claudeCache = { fetchedAtMs: this.now(), card: null }
        return null
      } finally {
        this.claudeInFlight = null
      }
    })()
    this.claudeInFlight = run
    return run
  }
}
