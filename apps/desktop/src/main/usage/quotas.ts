/**
 * Live subscription quotas aggregator for `agy`, `codex`, and optional native
 * Anthropic OAuth `claude` accounts.
 *
 * Strictly Electron-free, gracefully omits unavailable/unconfigured sources
 * without errors, and caches CLI / OAuth probes with bounded TTLs.
 */

import { execFile, spawn } from 'node:child_process'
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
import { join, resolve } from 'node:path'
import type { UsageQuotaCard, UsageQuotasResponse } from '../../shared/usage.ts'
import {
  parseAgyUsageOutput,
  parseClaudeOAuthUsagePayload,
  parseCodexAppServerRateLimits,
  parseCodexRateLimitsFromLines,
  parseCodexRateLimitsRecordFromLines,
} from './quotas-parsers.ts'

export {
  parseAgyUsageOutput,
  parseClaudeOAuthUsagePayload,
  parseCodexAppServerRateLimits,
  parseCodexRateLimitsFromLines,
}

const AGY_CACHE_TTL_MS = 2 * 60 * 1000
const AGY_TIMEOUT_MS = 10_000
const CLAUDE_CACHE_TTL_MS = 5 * 60 * 1000
const CLAUDE_TIMEOUT_MS = 4_000
const CODEX_PROBE_TIMEOUT_MS = 5_000
const CODEX_TAIL_BYTES = 512 * 1024
const CODEX_MAX_FILES_TO_CHECK = 12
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
  probeCodexRateLimits?: () => Promise<UsageQuotaCard | null>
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

function resolveCodexHomeDir(
  homeDir: string,
  env: Record<string, string | undefined>,
): string {
  const raw = env.CODEX_HOME?.trim()
  if (!raw) return join(homeDir, '.codex')
  if (raw === '~') return homeDir
  if (raw.startsWith('~/') || raw.startsWith('~\\')) {
    return resolve(join(homeDir, raw.slice(2)))
  }
  return resolve(raw)
}

function collectRecentCodexFiles(
  codexHomeDir: string,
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
  walk(join(codexHomeDir, 'sessions'))
  found.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return found.slice(0, CODEX_MAX_FILES_TO_CHECK)
}

function probeCodexAppServerRateLimits(
  env: Record<string, string | undefined>,
  now: () => number,
  timeoutMs = CODEX_PROBE_TIMEOUT_MS,
): Promise<UsageQuotaCard | null> {
  return new Promise((resolvePromise) => {
    let settled = false
    let sentRead = false
    let buf = ''
    let child: ReturnType<typeof spawn>
    try {
      const codexBin = 'codex'
      child = spawn(codexBin, ['app-server'], {
        env: { ...env } as NodeJS.ProcessEnv,
        stdio: ['pipe', 'pipe', 'ignore'],
      })
    } catch {
      resolvePromise(null)
      return
    }

    const finish = (card: UsageQuotaCard | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        child.stdin?.end()
      } catch {
        // ignore
      }
      try {
        child.kill('SIGTERM')
      } catch {
        // ignore
      }
      child.unref()
      resolvePromise(card)
    }

    const timer = setTimeout(() => finish(null), timeoutMs)
    timer.unref?.()

    const writeStdin = (payload: string): boolean => {
      if (settled || !child.stdin || child.stdin.destroyed) return false
      try {
        child.stdin.write(payload, (err) => {
          if (err) finish(null)
        })
        return true
      } catch {
        finish(null)
        return false
      }
    }

    child.on('error', () => finish(null))
    child.on('exit', () => finish(null))
    child.stdin?.on('error', () => finish(null))
    child.stdout?.on('error', () => finish(null))
    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (settled) return
      buf += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      let nl = buf.indexOf('\n')
      while (nl >= 0) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        nl = buf.indexOf('\n')
        if (!line.startsWith('{')) continue
        let msg: Record<string, unknown>
        try {
          msg = JSON.parse(line) as Record<string, unknown>
        } catch {
          continue
        }
        if (msg.id === 1 && !sentRead) {
          if (msg.error) {
            finish(null)
            return
          }
          sentRead = true
          if (
            !writeStdin(
              `${JSON.stringify({ jsonrpc: '2.0', method: 'initialized' })}\n` +
                `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'account/rateLimits/read', params: null })}\n`,
            )
          ) {
            return
          }
        } else if (msg.id === 2) {
          finish(
            msg.error ? null : parseCodexAppServerRateLimits(msg.result, now()),
          )
          return
        }
      }
    })

    writeStdin(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { clientInfo: { name: 'vela', version: '1.0.0' } },
      })}\n`,
    )
  })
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
  private readonly probeCodexRateLimits?: () => Promise<UsageQuotaCard | null>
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
    this.probeCodexRateLimits = options?.probeCodexRateLimits
    this.fetchFn = options?.fetchFn ?? fetch
    this.now = options?.now ?? Date.now
  }

  async getQuotas(options?: { force?: boolean }): Promise<UsageQuotasResponse> {
    const force = options?.force === true
    const fetchedAtMs = Math.trunc(this.now())
    const [agyCard, codexCard, claudeCard] = await Promise.all([
      this.fetchAgyQuota(force),
      this.fetchCodexQuota(force),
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
        if (card) {
          this.agyCache = { fetchedAtMs: this.now(), card }
          return card
        }
        const preserved = this.agyCache?.card ?? null
        this.agyCache = { fetchedAtMs: this.now(), card: preserved }
        return preserved
      } catch {
        const preserved = this.agyCache?.card ?? null
        this.agyCache = { fetchedAtMs: this.now(), card: preserved }
        return preserved
      } finally {
        this.agyInFlight = null
      }
    })()
    this.agyInFlight = run
    return run
  }

  private async fetchCodexQuota(
    force: boolean,
  ): Promise<UsageQuotaCard | null> {
    const codexHomeDir = resolveCodexHomeDir(this.homeDir, this.env)
    if (force) {
      if (this.probeCodexRateLimits) {
        try {
          const live = await this.probeCodexRateLimits()
          if (live) return live
        } catch {
          // Fall back to local transcript files.
        }
      } else if (existsSync(codexHomeDir)) {
        const live = await probeCodexAppServerRateLimits(
          { ...this.env, CODEX_HOME: codexHomeDir },
          this.now,
        )
        if (live) return live
      }
    }
    return this.readCodexQuota(codexHomeDir)
  }

  private readCodexQuota(codexHomeDir: string): UsageQuotaCard | null {
    const nowMs = this.now()
    let best: {
      card: UsageQuotaCard
      sortTsMs: number
      mtimeMs: number
    } | null = null
    for (const file of collectRecentCodexFiles(codexHomeDir)) {
      try {
        const parsed = parseCodexRateLimitsRecordFromLines(
          readTailLines(file.path, file.size),
          nowMs,
        )
        if (!parsed) continue
        const sortTsMs = parsed.recordTimestampMs ?? file.mtimeMs
        if (
          !best ||
          sortTsMs > best.sortTsMs ||
          (sortTsMs === best.sortTsMs && file.mtimeMs > best.mtimeMs)
        ) {
          best = { card: parsed.card, sortTsMs, mtimeMs: file.mtimeMs }
        }
      } catch {
        // Continue to next recent session file.
      }
    }
    return best?.card ?? null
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
          const authRejected = res.status === 401 || res.status === 403
          const preserved = authRejected
            ? null
            : (this.claudeCache?.card ?? null)
          this.claudeCache = { fetchedAtMs: this.now(), card: preserved }
          return preserved
        }
        const card = parseClaudeOAuthUsagePayload(await res.json(), this.now())
        const nextCard = card ?? this.claudeCache?.card ?? null
        this.claudeCache = { fetchedAtMs: this.now(), card: nextCard }
        return nextCard
      } catch {
        const preserved = this.claudeCache?.card ?? null
        this.claudeCache = { fetchedAtMs: this.now(), card: preserved }
        return preserved
      } finally {
        this.claudeInFlight = null
      }
    })()
    this.claudeInFlight = run
    return run
  }
}
