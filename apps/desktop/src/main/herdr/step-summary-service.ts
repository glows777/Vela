/**
 * Settled collapsed step-group LLM 1-line summary service:
 * - Private SQLite cache at `<userDataDir>/herdr-step-summaries.sqlite` via built-in
 *   `node:sqlite` (`DatabaseSync`, WAL mode — ZERO changes to Core `vela.db`)
 * - Bounded pruning (keeps latest 5,000 rows)
 * - Deterministic group fingerprint `herdr:<sha256[:16]>` over normalized settled
 *   tool names + key target paths/commands (shared across reloads and Desktop/iOS)
 * - Strictly settled step groups only (never streaming/in-flight groups)
 * - Concurrency 2, bounded queue 64, 10m per-hash failure cooldown,
 *   circuit breaker (3 consecutive provider failures -> 5m pause)
 * - Produces `{"en": "...", "zh": "..."}` concise 1-line human summary and silently
 *   skips when utility model is unconfigured/off/failing
 *
 * Strictly Electron-free.
 */

import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  buildStepGroupFingerprintPayload,
  cleanStepGroupSummary,
  extractStepSummaryKeyArg,
  type HerdrLocalizedSummary,
  type HerdrStepSummariesResult,
  type HerdrStepSummaryUpdate,
  normalizeStepSummaryToolName,
  type StepSummaryFingerprintTool,
} from '../../shared/herdr-step-summary.ts'
import type { UtilityModelRunner } from './utility-model.ts'

export const STEP_SUMMARY_DB_FILENAME = 'herdr-step-summaries.sqlite'
const STEP_SUMMARY_MAX_ROWS = 5_000
const STEP_SUMMARY_CONCURRENCY = 2
const STEP_SUMMARY_MAX_QUEUE = 64
const STEP_SUMMARY_MAX_PER_BATCH = 12
const STEP_SUMMARY_FAIL_COOLDOWN_MS = 10 * 60 * 1000
const STEP_SUMMARY_BREAKER_THRESHOLD = 3
const STEP_SUMMARY_BREAKER_PAUSE_MS = 5 * 60 * 1000

const MAX_TOOLS_IN_PROMPT = 24
const MAX_THINKING_CHARS = 500
const MAX_CONTEXT_CHARS = 280
const SUMMARY_MAX_OUTPUT_TOKENS = 200

const STEP_SUMMARY_SYSTEM_PROMPT = `You summarize a settled block of coding-agent thinking and tool calls into one concise, natural, human-readable line describing what this work accomplished.
Rules:
- Name the concrete file, module, command, test, or goal visible in the tool calls.
- NEVER use vague filler like "Ran tools", "Other steps", "Tool calls", "Executed commands", or "工具调用".
- Single concise line: 4–10 words in English; 8–22 characters in Simplified Chinese.
- Plain text only: no markdown, no HTML, no surrounding quotes, no trailing period.
- Stay strictly grounded in the provided tool calls and excerpts; never invent topics.
Return ONLY a JSON object with two localized strings, no prose or code fences:
{"en": "...", "zh": "..."}`

type StepSummaryToolInput = StepSummaryFingerprintTool & {
  isError?: boolean
}

export type SettledStepGroupJob = {
  terminal: string
  segmentKey: string
  settled: boolean
  tools: readonly StepSummaryToolInput[]
  thinking?: readonly string[]
  context?: string
}

export type HerdrStepSummaryServiceOptions = {
  dbPath?: string
  userDataDir?: string
  utilityModel: UtilityModelRunner
  concurrency?: number
  maxQueueSize?: number
  maxRows?: number
  failCooldownMs?: number
  breakerThreshold?: number
  breakerPauseMs?: number
  now?: () => number
  onSummaryReady?: (update: HerdrStepSummaryUpdate) => void
  onError?: (error: unknown, dbPath: string) => void
}

/**
 * Deterministic cross-platform fingerprint `herdr:<sha256[:16]>` over normalized
 * settled tool names and key target paths/commands.
 */
export function computeStepGroupKey(
  tools: readonly StepSummaryFingerprintTool[],
): string {
  const payload = buildStepGroupFingerprintPayload(tools)
  if (!payload) return ''
  const digest = createHash('sha256').update(payload).digest('hex').slice(0, 16)
  return `herdr:${digest}`
}

function buildToolSignature(tools: readonly StepSummaryToolInput[]): string {
  return tools
    .slice(0, 16)
    .map((tool) => normalizeStepSummaryToolName(tool.name))
    .join(',')
}

function clipPromptText(raw: string, maxChars: number): string {
  const clean = raw
    .replace(/\*\*|__|`|#/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (clean.length <= maxChars) return clean
  return `${clean.slice(0, maxChars - 1).trimEnd()}…`
}

export function buildStepSummaryPrompt(job: SettledStepGroupJob): string {
  const lines: string[] = ['Tool calls (in order):']
  const count = Math.min(job.tools.length, MAX_TOOLS_IN_PROMPT)
  for (let i = 0; i < count; i++) {
    const tool = job.tools[i]!
    const name = normalizeStepSummaryToolName(tool.name)
    const arg = extractStepSummaryKeyArg(tool.input, tool.name)
    const suffix = tool.isError ? ' [failed]' : ''
    lines.push(`${i + 1}. ${name}${arg ? ` — ${arg}` : ''}${suffix}`)
  }
  if (job.tools.length > count) {
    lines.push(`(+${job.tools.length - count} more tool calls)`)
  }
  if (job.thinking && job.thinking.length > 0) {
    let budget = MAX_THINKING_CHARS
    const excerpts: string[] = []
    for (const raw of job.thinking) {
      if (budget <= 40 || excerpts.length >= 3) break
      const part = clipPromptText(raw, Math.min(200, budget))
      if (!part) continue
      excerpts.push(`- ${part}`)
      budget -= part.length
    }
    if (excerpts.length > 0) {
      lines.push('', 'Agent thinking excerpts (context):', ...excerpts)
    }
  }
  if (job.context?.trim()) {
    const ctx = clipPromptText(job.context, MAX_CONTEXT_CHARS)
    if (ctx) {
      lines.push('', 'Surrounding answer context:', ctx)
    }
  }
  return lines.join('\n')
}

function openStepSummaryDb(dbPath: string): DatabaseSync {
  if (dbPath !== ':memory:') {
    mkdirSync(dirname(dbPath), { recursive: true })
  }
  const db = new DatabaseSync(dbPath)
  if (dbPath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL;')
  }
  db.exec(`
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 1500;
    CREATE TABLE IF NOT EXISTS herdr_step_summaries (
      segment_key TEXT PRIMARY KEY,
      tool_signature TEXT,
      en TEXT NOT NULL,
      zh TEXT NOT NULL,
      model TEXT,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_herdr_step_summaries_updated_at
      ON herdr_step_summaries(updated_at DESC);
  `)
  return db
}

export class HerdrStepSummaryService {
  private readonly utilityModel: UtilityModelRunner
  private readonly concurrency: number
  private readonly maxQueueSize: number
  private readonly maxRows: number
  private readonly failCooldownMs: number
  private readonly breakerThreshold: number
  private readonly breakerPauseMs: number
  private readonly now: () => number
  private readonly onSummaryReady?: (update: HerdrStepSummaryUpdate) => void
  private readonly onError?: (error: unknown, dbPath: string) => void
  private readonly dbPath: string | null

  private db: DatabaseSync | null = null
  private dbOpenFailed = false
  private disposed = false
  private readonly queue: SettledStepGroupJob[] = []
  private readonly queued = new Set<string>()
  private readonly inFlight = new Set<string>()
  private readonly subscribersByKey = new Map<string, Set<string>>()
  private readonly activeAborts = new Set<AbortController>()
  private readonly failedUntil = new Map<string, number>()
  private running = 0
  private consecutiveErrors = 0
  private pausedUntil = 0

  constructor(options: HerdrStepSummaryServiceOptions) {
    this.utilityModel = options.utilityModel
    this.concurrency = Math.max(
      1,
      options.concurrency ?? STEP_SUMMARY_CONCURRENCY,
    )
    this.maxQueueSize = Math.max(
      1,
      options.maxQueueSize ?? STEP_SUMMARY_MAX_QUEUE,
    )
    this.maxRows = Math.max(1, options.maxRows ?? STEP_SUMMARY_MAX_ROWS)
    this.failCooldownMs = Math.max(
      0,
      options.failCooldownMs ?? STEP_SUMMARY_FAIL_COOLDOWN_MS,
    )
    this.breakerThreshold = Math.max(
      1,
      options.breakerThreshold ?? STEP_SUMMARY_BREAKER_THRESHOLD,
    )
    this.breakerPauseMs = Math.max(
      0,
      options.breakerPauseMs ?? STEP_SUMMARY_BREAKER_PAUSE_MS,
    )
    this.now = options.now ?? (() => Date.now())
    this.onSummaryReady = options.onSummaryReady
    this.onError = options.onError
    this.dbPath =
      options.dbPath ??
      (options.userDataDir
        ? join(options.userDataDir, STEP_SUMMARY_DB_FILENAME)
        : null)
  }

  private getDb(): DatabaseSync | null {
    if (this.disposed || !this.dbPath || this.dbOpenFailed) return null
    if (!this.db) {
      try {
        this.db = openStepSummaryDb(this.dbPath)
      } catch (error) {
        this.dbOpenFailed = true
        if (this.onError) {
          this.onError(error, this.dbPath)
        } else {
          const detail = error instanceof Error ? error.message : String(error)
          console.warn(
            `[herdr-step-summary] Disabling LLM step summaries: failed to open SQLite cache at ${this.dbPath} (${detail})`,
          )
        }
        return null
      }
    }
    return this.db
  }

  /** Reads cached summaries synchronously from private SQLite WAL store. */
  readBatch(keys: readonly string[]): Record<string, HerdrLocalizedSummary> {
    const out: Record<string, HerdrLocalizedSummary> = {}
    const db = this.getDb()
    if (!db || keys.length === 0) return out
    const unique = [...new Set(keys.filter((k) => k.trim().length > 0))]
    const chunk = 100
    for (let i = 0; i < unique.length; i += chunk) {
      const slice = unique.slice(i, i + chunk)
      const placeholders = slice.map(() => '?').join(',')
      try {
        const rows = db
          .prepare(
            `SELECT segment_key, en, zh FROM herdr_step_summaries WHERE segment_key IN (${placeholders})`,
          )
          .all(...slice) as Array<{
          segment_key: string
          en: string
          zh: string
        }>
        for (const row of rows) {
          if (row.en || row.zh) {
            out[row.segment_key] = { en: row.en, zh: row.zh }
          }
        }
      } catch {
        return out
      }
    }
    return out
  }

  readOne(segmentKey: string): HerdrLocalizedSummary | null {
    if (!segmentKey) return null
    return this.readBatch([segmentKey])[segmentKey] ?? null
  }

  /** Returns cached summaries and pending flags for the given keys (read-only RPC). */
  getStatusForKeys(keys: readonly string[]): HerdrStepSummariesResult {
    const summaries = this.readBatch(keys)
    const pending: string[] = []
    for (const key of new Set(keys)) {
      if (!summaries[key] && (this.queued.has(key) || this.inFlight.has(key))) {
        pending.push(key)
      }
    }
    return { summaries, pending }
  }

  /**
   * Reads cached summaries immediately and enqueues background generation for
   * uncached **settled** groups (newest first, up to 12 per batch).
   */
  resolveBatch(
    jobs: readonly SettledStepGroupJob[],
    generate = true,
  ): HerdrStepSummariesResult {
    const keys = jobs.map((j) => j.segmentKey).filter(Boolean)
    const summaries = this.readBatch(keys)
    if (!generate || !this.canGenerate()) {
      return { summaries, pending: [] }
    }
    const pending: string[] = []
    let enqueued = 0
    for (
      let i = jobs.length - 1;
      i >= 0 && enqueued < STEP_SUMMARY_MAX_PER_BATCH;
      i--
    ) {
      const job = jobs[i]!
      if (!job.settled || !job.segmentKey || job.tools.length === 0) continue
      if (summaries[job.segmentKey]) continue
      if (
        this.queued.has(job.segmentKey) ||
        this.inFlight.has(job.segmentKey)
      ) {
        this.trackSubscriber(job.segmentKey, job.terminal)
        pending.push(job.segmentKey)
        continue
      }
      if (this.isCooledDown(job.segmentKey)) continue
      if (this.enqueue(job)) {
        pending.push(job.segmentKey)
        enqueued++
      }
    }
    return { summaries, pending }
  }

  /** Enqueues a single settled step-group job. Rejects non-settled/empty/cooled-down jobs. */
  enqueue(job: SettledStepGroupJob): boolean {
    if (
      this.disposed ||
      !job.settled ||
      !job.segmentKey ||
      job.tools.length === 0
    ) {
      return false
    }
    if (!this.canGenerate()) return false
    if (this.queued.has(job.segmentKey) || this.inFlight.has(job.segmentKey)) {
      this.trackSubscriber(job.segmentKey, job.terminal)
      return true
    }
    if (this.isCooledDown(job.segmentKey)) return false
    this.trackSubscriber(job.segmentKey, job.terminal)
    this.queued.add(job.segmentKey)
    this.queue.push(job)
    while (this.queue.length > this.maxQueueSize) {
      const dropped = this.queue.shift()
      if (dropped) {
        this.queued.delete(dropped.segmentKey)
        this.subscribersByKey.delete(dropped.segmentKey)
      }
    }
    this.pump()
    return true
  }

  /** Waits for queued + in-flight background jobs to settle (for deterministic tests). */
  async waitIdle(timeoutMs = 5_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs
    while (this.running > 0 || this.queue.length > 0) {
      if (Date.now() >= deadline) return false
      await new Promise((r) => setTimeout(r, 10))
    }
    return true
  }

  /** Returns stored row count in the private SQLite cache (for diagnostics/tests). */
  rowCount(): number {
    const db = this.getDb()
    if (!db) return 0
    try {
      const row = db
        .prepare('SELECT COUNT(*) AS count FROM herdr_step_summaries')
        .get() as { count?: number } | undefined
      return Number(row?.count ?? 0)
    } catch {
      return 0
    }
  }

  isBreakerOpen(): boolean {
    return this.pausedUntil > 0 && this.now() < this.pausedUntil
  }

  /** Number of segment keys with pending subscriber sets (for leak checks/tests). */
  get subscriberCount(): number {
    return this.subscribersByKey.size
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.queue.length = 0
    this.queued.clear()
    this.subscribersByKey.clear()
    for (const abort of this.activeAborts) {
      abort.abort()
    }
    this.activeAborts.clear()
    if (this.db) {
      try {
        this.db.close()
      } catch {
        // Ignore close errors during shutdown.
      }
      this.db = null
    }
  }

  private trackSubscriber(segmentKey: string, terminal: string): void {
    if (!terminal) return
    let set = this.subscribersByKey.get(segmentKey)
    if (!set) {
      set = new Set<string>()
      this.subscribersByKey.set(segmentKey, set)
    }
    set.add(terminal)
  }

  private canGenerate(): boolean {
    if (this.disposed || this.dbOpenFailed) return false
    if (this.dbPath && !this.getDb()) return false
    if (this.isBreakerOpen()) return false
    return this.utilityModel.isConfigured()
  }

  private isCooledDown(segmentKey: string): boolean {
    const until = this.failedUntil.get(segmentKey)
    if (until === undefined) return false
    if (this.now() < until) return true
    this.failedUntil.delete(segmentKey)
    return false
  }

  private pump(): void {
    while (
      !this.disposed &&
      this.running < this.concurrency &&
      this.queue.length > 0
    ) {
      if (this.isBreakerOpen()) {
        // Drain queue silently while circuit breaker is open.
        for (const dropped of this.queue.splice(0)) {
          this.queued.delete(dropped.segmentKey)
          this.subscribersByKey.delete(dropped.segmentKey)
        }
        return
      }
      const job = this.queue.shift()!
      this.queued.delete(job.segmentKey)
      this.inFlight.add(job.segmentKey)
      this.running++
      void this.runJob(job)
    }
  }

  private async runJob(job: SettledStepGroupJob): Promise<void> {
    const abort = new AbortController()
    this.activeAborts.add(abort)
    try {
      const existing = this.readOne(job.segmentKey)
      if (existing) {
        this.emitReady(job.segmentKey, existing)
        return
      }
      const res = await this.utilityModel.generateDetailed({
        system: STEP_SUMMARY_SYSTEM_PROMPT,
        prompt: buildStepSummaryPrompt(job),
        maxOutputTokens: SUMMARY_MAX_OUTPUT_TOKENS,
        signal: abort.signal,
      })
      if (this.disposed || abort.signal.aborted) return
      if (!res.ok) {
        if (res.reason === 'error' || res.reason === 'timeout') {
          this.recordFailure(job.segmentKey, true)
        }
        return
      }
      const summary = cleanStepGroupSummary(res.text)
      if (!summary) {
        this.recordFailure(job.segmentKey, true)
        return
      }
      this.consecutiveErrors = 0
      this.pausedUntil = 0
      this.upsertAndPrune(
        job.segmentKey,
        buildToolSignature(job.tools),
        summary,
        res.model,
      )
      this.emitReady(job.segmentKey, summary)
    } finally {
      this.activeAborts.delete(abort)
      this.inFlight.delete(job.segmentKey)
      this.subscribersByKey.delete(job.segmentKey)
      this.running--
      if (!this.disposed) this.pump()
    }
  }

  private emitReady(segmentKey: string, summary: HerdrLocalizedSummary): void {
    const terminals = this.subscribersByKey.get(segmentKey)
    this.subscribersByKey.delete(segmentKey)
    if (!this.onSummaryReady || !terminals) return
    for (const terminal of terminals) {
      this.onSummaryReady({ terminal, segmentKey, summary })
    }
  }

  private recordFailure(segmentKey: string, providerError: boolean): void {
    const now = this.now()
    if (this.failedUntil.size > 1_024) {
      for (const [k, until] of this.failedUntil) {
        if (now >= until) this.failedUntil.delete(k)
      }
    }
    this.failedUntil.set(segmentKey, now + this.failCooldownMs)
    if (providerError) {
      this.consecutiveErrors++
      if (this.consecutiveErrors >= this.breakerThreshold) {
        this.pausedUntil = now + this.breakerPauseMs
        this.consecutiveErrors = 0
      }
    }
  }

  private upsertAndPrune(
    segmentKey: string,
    toolSignature: string,
    summary: HerdrLocalizedSummary,
    model: string,
  ): void {
    const db = this.getDb()
    if (!db) return
    const updatedAt = this.now()
    try {
      db.prepare(
        `INSERT INTO herdr_step_summaries (segment_key, tool_signature, en, zh, model, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(segment_key) DO UPDATE SET
           tool_signature = excluded.tool_signature,
           en = excluded.en,
           zh = excluded.zh,
           model = excluded.model,
           updated_at = excluded.updated_at`,
      ).run(
        segmentKey,
        toolSignature || null,
        summary.en,
        summary.zh,
        model || null,
        updatedAt,
      )
      const countRow = db
        .prepare('SELECT COUNT(*) AS count FROM herdr_step_summaries')
        .get() as { count?: number } | undefined
      if (Number(countRow?.count ?? 0) > this.maxRows) {
        db.prepare(
          `DELETE FROM herdr_step_summaries
           WHERE segment_key NOT IN (
             SELECT segment_key FROM herdr_step_summaries
             ORDER BY updated_at DESC, rowid DESC
             LIMIT ?
           )`,
        ).run(this.maxRows)
      }
    } catch {
      // Cache persistence is strictly best-effort and never throws into chat.
    }
  }
}
