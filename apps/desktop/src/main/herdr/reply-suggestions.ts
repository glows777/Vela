/**
 * All-engine background quick-reply suggestion service (`ReplyChips`):
 * - 256-entry SHA-256 LRU cache keyed by turn hash
 * - Single-flight deduplication by turn hash across concurrent Desktop + iOS callers
 * - 600ms idle settle debounce (cancelled immediately if terminal resumes working/blocked)
 * - Optional direct `~/.vela` utility-model call producing 1–3 crisp short reply chips
 *   (`<= 48` chars, matching turn language `en`/`zh`)
 * - Instant zero-LLM fallback via `herdr-reply-offers.ts` when utility model is
 *   unconfigured, `'off'`, failing, or timed out
 * - Clean merge with Claude Code live dim suggestion (#1, max 3 unique chips)
 *
 * Strictly Electron-free.
 */

import { createHash } from 'node:crypto'
import {
  detectTurnLanguage,
  extractReplyOffers,
  MAX_REPLY_CHIP_CHARS,
  MAX_REPLY_CHIPS,
  mergeReplyChips,
  stripReplyMarkup,
} from '../../shared/herdr-reply-offers.ts'
import {
  type HerdrReplySuggestionsState,
  parseFirstJsonObject,
} from '../../shared/herdr-step-summary.ts'
import type { UtilityModelRunner } from './utility-model.ts'

export const REPLY_SUGGESTIONS_CACHE_MAX = 256
export const REPLY_SUGGESTIONS_DEBOUNCE_MS = 600
const REPLY_FAILURE_COOLDOWN_MS = 60_000
const REPLY_PROMPT_TAIL_CHARS = 2_000
const REPLY_MAX_OUTPUT_TOKENS = 160

const REPLY_SYSTEM_PROMPT = `You suggest 1 to 3 ultra-short quick-reply chips a user could click to answer an AI coding agent's latest message.
Rules:
- Suggest replies ONLY when the agent explicitly asks a question, offers concrete next steps, or presents choices to pick from.
- If the agent's message is a plain completion or factual report with NO question, NO offer, and NO choice, return {"replies": []}.
- Match the language of the agent's message strictly (Simplified Chinese for Chinese turns; English for English turns).
- Each reply MUST be <= 48 characters, plain text only, written as the user would send it (e.g. "Push and open PR", "只提交到本地", "Run the full test suite", "继续修复剩余测试").
- No markdown, no surrounding quotes, no numbering prefixes, no shell commands with pipes or code blocks.
Return ONLY valid JSON with no prose or code fences:
{"replies": ["...", "..."]}`

const CODE_LIKE_CHIP_RE = /[{}[\]<>`]|^\s*(?:\/|\\|git\s|npm\s|bun\s|cd\s)/i
const OUTER_QUOTES_RE = /^["'“「『](.*)["'”」』]$/
const LIST_PREFIX_RE = /^(?:\d+[.)、]\s*|[-*•]\s*)/

export type ReplySuggestionTurnInput = {
  terminal: string
  engine: string
  isIdle: boolean
  messageId: string
  assistantText: string
  claudeDimSuggestion?: string | null
}

export type HerdrReplySuggestionServiceOptions = {
  utilityModel: UtilityModelRunner
  readClaudeDimSuggestion?: (address: string) => Promise<string | null>
  debounceMs?: number
  maxCacheEntries?: number
  failureCooldownMs?: number
  now?: () => number
  onUpdate?: (state: HerdrReplySuggestionsState) => void
}

/** Deterministic SHA-256 turn hash over normalized engine + message ID + tail text. */
export function computeReplyTurnHash(
  engine: string,
  messageId: string,
  assistantText: string,
): string {
  const tail = assistantText.trim().slice(-REPLY_PROMPT_TAIL_CHARS)
  return createHash('sha256')
    .update(`${engine.trim().toLowerCase()}\0${messageId.trim()}\0${tail}`)
    .digest('hex')
}

function sanitizeLlmChip(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  let text = stripReplyMarkup(raw)
    .replace(/\r?\n[\s\S]*$/, '')
    .replace(/\s+/g, ' ')
    .replace(LIST_PREFIX_RE, '')
    .trim()
  const quoted = OUTER_QUOTES_RE.exec(text)
  if (quoted?.[1]) text = quoted[1].trim()
  text = text.replace(/[.。!！;；]+$/, '').trim()
  if (!text || CODE_LIKE_CHIP_RE.test(text)) return null
  const len = Array.from(text).length
  if (len < 2 || len > MAX_REPLY_CHIP_CHARS) return null
  return text
}

/** Parses and validates utility-model JSON output into 0..3 crisp chips (`<= 48` chars). */
export function parseReplyChipsResponse(raw: string): string[] | null {
  const rec = parseFirstJsonObject(raw)
  if (!rec) return null
  const list = Array.isArray(rec.replies)
    ? rec.replies
    : Array.isArray(rec.suggestions)
      ? rec.suggestions
      : null
  if (!list) return null
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of list) {
    const clean = sanitizeLlmChip(item)
    if (!clean) continue
    const key = clean.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(clean)
    if (out.length >= MAX_REPLY_CHIPS) break
  }
  return out
}

function buildReplyPrompt(assistantText: string): string {
  const lang = detectTurnLanguage(assistantText)
  const tail = stripReplyMarkup(assistantText)
    .trim()
    .slice(-REPLY_PROMPT_TAIL_CHARS)
  const langInstruction =
    lang === 'zh'
      ? 'Target language: Simplified Chinese (简体中文).'
      : 'Target language: English.'
  return `${langInstruction}\n\nLatest assistant message:\n"""\n${tail}\n"""\n\nReturn JSON {"replies": [...]}:`
}

type PendingDebounce = {
  turnHash: string
  timer: ReturnType<typeof setTimeout>
  abort: AbortController
}

export class HerdrReplySuggestionService {
  private readonly utilityModel: UtilityModelRunner
  private readonly readClaudeDimSuggestion?: (
    address: string,
  ) => Promise<string | null>
  private readonly debounceMs: number
  private readonly maxCacheEntries: number
  private readonly failureCooldownMs: number
  private readonly now: () => number
  private readonly onUpdate?: (state: HerdrReplySuggestionsState) => void

  private readonly cache = new Map<string, string[]>()
  private readonly inFlight = new Map<string, Promise<string[] | null>>()
  private readonly failedUntil = new Map<string, number>()
  private readonly pendingByTerminal = new Map<string, PendingDebounce>()
  private readonly activeHashByTerminal = new Map<string, string>()
  private disposed = false

  constructor(options: HerdrReplySuggestionServiceOptions) {
    this.utilityModel = options.utilityModel
    this.readClaudeDimSuggestion = options.readClaudeDimSuggestion
    this.debounceMs = Math.max(
      0,
      options.debounceMs ?? REPLY_SUGGESTIONS_DEBOUNCE_MS,
    )
    this.maxCacheEntries = Math.max(
      1,
      options.maxCacheEntries ?? REPLY_SUGGESTIONS_CACHE_MAX,
    )
    this.failureCooldownMs = Math.max(
      0,
      options.failureCooldownMs ?? REPLY_FAILURE_COOLDOWN_MS,
    )
    this.now = options.now ?? (() => Date.now())
    this.onUpdate = options.onUpdate
  }

  /** Resolves immediate chips (cache hit or instant regex fallback) and schedules debounced LLM polish. */
  resolveForTurn(input: ReplySuggestionTurnInput): HerdrReplySuggestionsState {
    const { terminal, engine, isIdle, messageId, assistantText } = input
    if (this.disposed || !isIdle || !assistantText.trim()) {
      this.cancelTerminal(terminal)
      return { terminal, turnHash: '', chips: [], pending: false }
    }

    const turnHash = computeReplyTurnHash(engine, messageId, assistantText)
    this.activeHashByTerminal.set(terminal, turnHash)
    const fallbackChips = extractReplyOffers(assistantText)
    const shouldProbeClaude =
      engine.trim().toLowerCase() === 'claude' &&
      !input.claudeDimSuggestion &&
      Boolean(this.readClaudeDimSuggestion)

    const cached = this.touchCache(turnHash)
    if (cached !== undefined) {
      if (shouldProbeClaude) {
        this.scheduleSettle(input, turnHash, cached, false)
        return {
          terminal,
          turnHash,
          chips: mergeReplyChips(input.claudeDimSuggestion, cached),
          pending: true,
        }
      }
      this.clearPendingTimer(terminal)
      return {
        terminal,
        turnHash,
        chips: mergeReplyChips(input.claudeDimSuggestion, cached),
        pending: false,
      }
    }

    const cooledDown = this.isCooledDown(turnHash)
    const canCallLlm = !cooledDown && this.utilityModel.isConfigured()

    if (!canCallLlm && !shouldProbeClaude) {
      this.clearPendingTimer(terminal)
      return {
        terminal,
        turnHash,
        chips: mergeReplyChips(input.claudeDimSuggestion, fallbackChips),
        pending: false,
      }
    }

    this.scheduleSettle(input, turnHash, fallbackChips, canCallLlm)
    return {
      terminal,
      turnHash,
      chips: mergeReplyChips(input.claudeDimSuggestion, fallbackChips),
      pending: true,
    }
  }

  /** Cancels any debounced or active background suggestion work for `terminal`. */
  cancelTerminal(terminal: string): void {
    this.activeHashByTerminal.delete(terminal)
    this.clearPendingTimer(terminal)
  }

  /** Returns the current number of cached turn-hash entries (for diagnostics/tests). */
  get cacheSize(): number {
    return this.cache.size
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const pending of this.pendingByTerminal.values()) {
      clearTimeout(pending.timer)
      pending.abort.abort()
    }
    this.pendingByTerminal.clear()
    this.activeHashByTerminal.clear()
    this.inFlight.clear()
    this.failedUntil.clear()
    this.cache.clear()
  }

  private clearPendingTimer(terminal: string): void {
    const existing = this.pendingByTerminal.get(terminal)
    if (!existing) return
    clearTimeout(existing.timer)
    existing.abort.abort()
    this.pendingByTerminal.delete(terminal)
  }

  private touchCache(turnHash: string): string[] | undefined {
    const hit = this.cache.get(turnHash)
    if (hit === undefined) return undefined
    this.cache.delete(turnHash)
    this.cache.set(turnHash, hit)
    return hit
  }

  private writeCache(turnHash: string, chips: string[]): void {
    this.cache.delete(turnHash)
    this.cache.set(turnHash, chips)
    while (this.cache.size > this.maxCacheEntries) {
      const oldest = this.cache.keys().next().value
      if (oldest === undefined) break
      this.cache.delete(oldest)
    }
  }

  private isCooledDown(turnHash: string): boolean {
    const until = this.failedUntil.get(turnHash)
    if (until === undefined) return false
    if (this.now() < until) return true
    this.failedUntil.delete(turnHash)
    return false
  }

  private scheduleSettle(
    input: ReplySuggestionTurnInput,
    turnHash: string,
    fallbackChips: string[],
    canCallLlm: boolean,
  ): void {
    const existing = this.pendingByTerminal.get(input.terminal)
    if (existing && existing.turnHash === turnHash) {
      return
    }
    this.clearPendingTimer(input.terminal)
    const abort = new AbortController()
    const timer = setTimeout(() => {
      if (this.disposed || abort.signal.aborted) return
      if (this.activeHashByTerminal.get(input.terminal) !== turnHash) return
      void this.executeSettled(
        input,
        turnHash,
        fallbackChips,
        canCallLlm,
        abort,
      )
    }, this.debounceMs)
    timer.unref?.()
    this.pendingByTerminal.set(input.terminal, { turnHash, timer, abort })
  }

  private async executeSettled(
    input: ReplySuggestionTurnInput,
    turnHash: string,
    fallbackChips: string[],
    canCallLlm: boolean,
    abort: AbortController,
  ): Promise<void> {
    const { terminal, engine, assistantText } = input
    const claudePromise =
      engine.trim().toLowerCase() === 'claude' &&
      !input.claudeDimSuggestion &&
      this.readClaudeDimSuggestion
        ? this.readClaudeDimSuggestion(terminal).catch(() => null)
        : Promise.resolve(input.claudeDimSuggestion ?? null)

    const llmPromise = canCallLlm
      ? this.runSingleFlight(turnHash, assistantText)
      : Promise.resolve<string[] | null>(null)

    const [claudeDim, llmChips] = await Promise.all([claudePromise, llmPromise])
    const currentPending = this.pendingByTerminal.get(terminal)
    if (currentPending?.abort === abort) {
      this.pendingByTerminal.delete(terminal)
    }
    if (this.disposed || abort.signal.aborted) return
    if (this.activeHashByTerminal.get(terminal) !== turnHash) return

    const baseChips = llmChips !== null ? llmChips : fallbackChips
    const merged = mergeReplyChips(claudeDim, baseChips)
    this.onUpdate?.({
      terminal,
      turnHash,
      chips: merged,
      pending: false,
    })
  }

  private runSingleFlight(
    turnHash: string,
    assistantText: string,
  ): Promise<string[] | null> {
    const cached = this.touchCache(turnHash)
    if (cached !== undefined) return Promise.resolve(cached)
    const existing = this.inFlight.get(turnHash)
    if (existing) return existing

    const task = (async (): Promise<string[] | null> => {
      const res = await this.utilityModel.generateDetailed({
        system: REPLY_SYSTEM_PROMPT,
        prompt: buildReplyPrompt(assistantText),
        maxOutputTokens: REPLY_MAX_OUTPUT_TOKENS,
      })
      if (!res.ok) {
        if (res.reason === 'error' || res.reason === 'timeout') {
          this.failedUntil.set(turnHash, this.now() + this.failureCooldownMs)
        }
        return null
      }
      const parsed = parseReplyChipsResponse(res.text)
      if (parsed === null) {
        this.failedUntil.set(turnHash, this.now() + this.failureCooldownMs)
        return null
      }
      this.writeCache(turnHash, parsed)
      return parsed
    })().finally(() => {
      if (this.inFlight.get(turnHash) === task) {
        this.inFlight.delete(turnHash)
      }
    })

    this.inFlight.set(turnHash, task)
    return task
  }
}
