/**
 * Cross-5-Engine `afterturn` Skill Auto-Extraction background service:
 * - Private `node:sqlite` WAL store at `<userDataDir>/herdr-skill-extraction.sqlite`
 *   (ZERO changes to Core `vela.db`, bounded row pruning, fail-closed on DB errors)
 * - Alma-proven zero-LLM fast gates: enabled toggle, utility model availability,
 *   per-session permanent silence on dismiss, global exponential dismissal backoff
 *   `[1, 3, 7, 14, 30]` days (reset on accept), minimum tool calls (default `5`,
 *   clamped `3..15`), and doubling re-analysis gate
 * - Circuit breaker (3 consecutive provider failures -> 5m pause)
 * - 2-phase Utility Model pipeline (Phase 1 Judge with `~/.agents/skills/` inventory
 *   -> Phase 2 Author generating strictly validated `SKILL.md`)
 * - Review-first default (`autoSave: false`), installing via `personal-skill-installer.ts`
 *   only on explicit `acceptSuggestion` (or opt-in `autoSave: true`)
 *
 * Strictly Electron-free.
 */

import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { Message } from '../../shared/bridge.ts'
import {
  clampSkillExtractionMinToolCalls,
  isValidSkillSlug,
  parseAndValidateSkillMarkdown,
  SKILL_EXTRACTION_DEFAULT_AUTO_SAVE,
  SKILL_EXTRACTION_DEFAULT_ENABLED,
  SKILL_EXTRACTION_DEFAULT_MIN_TOOL_CALLS,
  SKILL_EXTRACTION_QUIET_DAYS,
  type SkillExtractionSettings,
  type SkillExtractionSnapshot,
  type SkillSuggestionAction,
  type SkillSuggestionActionResult,
  type SkillSuggestionRecord,
  type SkillSuggestionStatus,
  type SkillSuggestionUpdate,
  sanitizeSkillMarkdownFrontmatter,
  stripOuterMarkdownFence,
} from '../../shared/herdr-skill-extraction.ts'
import { parseFirstJsonObject } from '../../shared/herdr-step-summary.ts'
import {
  installPersonalSkill,
  listPersonalSkills,
  type PersonalSkillInstallerOptions,
  readPersonalSkillContent,
} from '../integrations/personal-skill-installer.ts'
import {
  detectSessionFrictionSignals,
  FRICTION_MIN_TOOL_CALLS,
} from './skill-extraction-friction.ts'
import {
  buildSkillAnalysisPrompt,
  buildSkillConversationSummary,
  buildSkillGenerationPrompt,
  countSettledToolCalls,
} from './skill-extraction-prompts.ts'
import {
  insertSuggestionAndPrune,
  META_KEY_DISMISS_STREAK,
  META_KEY_QUIET_UNTIL_MS,
  markSessionSilenced,
  openSkillExtractionDb,
  querySuggestionsForTerminal,
  readMetaInt,
  readSessionState,
  readSuggestionRow,
  runImmediateTransaction,
  stampAnalyzedTools,
  suggestionRowToRecord,
  writeMetaInt,
} from './skill-extraction-store.ts'
import type { UtilityModelRunner } from './utility-model.ts'

export const SKILL_EXTRACTION_DB_FILENAME = 'herdr-skill-extraction.sqlite'
const SKILL_EXTRACTION_MAX_SUGGESTIONS = 500
const SKILL_EXTRACTION_BREAKER_THRESHOLD = 3
const SKILL_EXTRACTION_BREAKER_PAUSE_MS = 5 * 60 * 1000
const SKILL_JUDGE_MAX_TOKENS = 1_024
const SKILL_JUDGE_TIMEOUT_MS = 30_000
const SKILL_AUTHOR_MAX_TOKENS = 4_096
const SKILL_AUTHOR_TIMEOUT_MS = 60_000
const MS_PER_DAY = 24 * 60 * 60 * 1000

export type SkillExtractionTurnInput = {
  terminal: string
  sessionKey: string
  turnId: string
  messages: readonly Message[]
  isAgent: boolean
  isSubagent?: boolean
}

export type SkillSuggestionActionScope = {
  terminal?: string
  sessionKey?: string
}

export type HerdrSkillExtractionServiceOptions = {
  dbPath?: string
  userDataDir?: string
  utilityModel: UtilityModelRunner
  getSettings?: () => Partial<SkillExtractionSettings>
  installerOptions?: PersonalSkillInstallerOptions
  maxSuggestions?: number
  breakerThreshold?: number
  breakerPauseMs?: number
  now?: () => number
  onSuggestionUpdate?: (update: SkillSuggestionUpdate) => void
  onError?: (error: unknown, dbPath: string) => void
}

export class HerdrSkillExtractionService {
  private readonly utilityModel: UtilityModelRunner
  private readonly getSettingsFn?: () => Partial<SkillExtractionSettings>
  private readonly installerOptions?: PersonalSkillInstallerOptions
  private readonly maxSuggestions: number
  private readonly breakerThreshold: number
  private readonly breakerPauseMs: number
  private readonly now: () => number
  private readonly onSuggestionUpdate?: (update: SkillSuggestionUpdate) => void
  private readonly onError?: (error: unknown, dbPath: string) => void
  private readonly dbPath: string | null

  private db: DatabaseSync | null = null
  private dbOpenFailed = false
  private disposed = false
  private readonly inFlightSessions = new Set<string>()
  private readonly activeAborts = new Set<AbortController>()
  private consecutiveErrors = 0
  private pausedUntil = 0

  constructor(options: HerdrSkillExtractionServiceOptions) {
    this.utilityModel = options.utilityModel
    this.getSettingsFn = options.getSettings
    this.installerOptions = options.installerOptions
    this.maxSuggestions = Math.max(
      1,
      options.maxSuggestions ?? SKILL_EXTRACTION_MAX_SUGGESTIONS,
    )
    this.breakerThreshold = Math.max(
      1,
      options.breakerThreshold ?? SKILL_EXTRACTION_BREAKER_THRESHOLD,
    )
    this.breakerPauseMs = Math.max(
      0,
      options.breakerPauseMs ?? SKILL_EXTRACTION_BREAKER_PAUSE_MS,
    )
    this.now = options.now ?? (() => Date.now())
    this.onSuggestionUpdate = options.onSuggestionUpdate
    this.onError = options.onError
    this.dbPath =
      options.dbPath ??
      (options.userDataDir
        ? join(options.userDataDir, SKILL_EXTRACTION_DB_FILENAME)
        : null)
  }

  private resolveSettings(): SkillExtractionSettings {
    const raw = this.getSettingsFn?.()
    return {
      enabled: raw?.enabled ?? SKILL_EXTRACTION_DEFAULT_ENABLED,
      minToolCalls: clampSkillExtractionMinToolCalls(
        raw?.minToolCalls ?? SKILL_EXTRACTION_DEFAULT_MIN_TOOL_CALLS,
      ),
      autoSave: raw?.autoSave ?? SKILL_EXTRACTION_DEFAULT_AUTO_SAVE,
    }
  }

  private getDb(): DatabaseSync | null {
    if (this.disposed || !this.dbPath || this.dbOpenFailed) return null
    if (!this.db) {
      try {
        this.db = openSkillExtractionDb(this.dbPath)
      } catch (error) {
        this.dbOpenFailed = true
        if (this.onError) {
          this.onError(error, this.dbPath)
        } else {
          const detail = error instanceof Error ? error.message : String(error)
          console.warn(
            `[herdr-skill-extraction] Disabling skill extraction: failed to open SQLite DB at ${this.dbPath} (${detail})`,
          )
        }
        return null
      }
    }
    return this.db
  }

  /**
   * Synchronous zero-I/O-network pre-check used by `intelligence-wiring.ts`
   * before scheduling timers or fetching unwatched local/SSH transcripts.
   */
  canEvaluate(sessionKey?: string): boolean {
    if (this.disposed || this.isBreakerOpen()) return false
    const settings = this.resolveSettings()
    if (!settings.enabled || !this.utilityModel.isConfigured()) return false
    const db = this.getDb()
    if (!db) return false
    const quiet = readMetaInt(db, META_KEY_QUIET_UNTIL_MS)
    if (!quiet.ok) return false
    if (quiet.value > 0 && this.now() < quiet.value) return false
    const key = sessionKey?.trim()
    if (key) {
      if (this.inFlightSessions.has(key)) return false
      const state = readSessionState(db, key)
      if (!state.ok || state.silenced) return false
    }
    return true
  }

  getBackoffState(): { dismissStreak: number; quietUntilMs: number } {
    const db = this.getDb()
    if (!db) return { dismissStreak: 0, quietUntilMs: 0 }
    const streak = readMetaInt(db, META_KEY_DISMISS_STREAK)
    const quiet = readMetaInt(db, META_KEY_QUIET_UNTIL_MS)
    return {
      dismissStreak: streak.ok ? streak.value : 0,
      quietUntilMs: quiet.ok ? quiet.value : 0,
    }
  }

  isBreakerOpen(): boolean {
    return this.pausedUntil > 0 && this.now() < this.pausedUntil
  }

  suggestionRowCount(): number {
    const db = this.getDb()
    if (!db) return 0
    try {
      const row = db
        .prepare('SELECT COUNT(*) AS count FROM suggestions')
        .get() as { count?: number } | undefined
      return Number(row?.count ?? 0)
    } catch {
      return 0
    }
  }

  async waitIdle(timeoutMs = 5_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs
    while (this.inFlightSessions.size > 0) {
      if (Date.now() >= deadline) return false
      await new Promise((r) => setTimeout(r, 10))
    }
    return true
  }

  getSnapshot(
    terminalAddress: string,
    sessionKey?: string,
  ): SkillExtractionSnapshot {
    const db = this.getDb()
    if (!db) {
      return {
        terminal: terminalAddress,
        sessionKey: sessionKey ?? '',
        silenced: false,
        quietUntilMs: 0,
        suggestions: [],
      }
    }
    const quiet = readMetaInt(db, META_KEY_QUIET_UNTIL_MS)
    const quietUntilMs = quiet.ok ? quiet.value : 0
    const rows = querySuggestionsForTerminal(db, terminalAddress, sessionKey)
    const effectiveSessionKey = sessionKey || rows[0]?.session_key || ''
    const sessionState = effectiveSessionKey
      ? readSessionState(db, effectiveSessionKey)
      : { ok: true as const, lastAnalyzedTools: 0, silenced: false }
    return {
      terminal: terminalAddress,
      sessionKey: effectiveSessionKey,
      silenced: sessionState.ok ? sessionState.silenced : true,
      quietUntilMs,
      suggestions: rows.map(suggestionRowToRecord),
    }
  }

  /**
   * Evaluates all Alma gates and, when eligible, runs the 2-phase Utility Model
   * Judge + Author pipeline to persist a review-first skill suggestion (or
   * auto-save when opted in).
   */
  async analyzeTurn(
    input: SkillExtractionTurnInput,
  ): Promise<SkillSuggestionRecord | null> {
    if (this.disposed || !input.isAgent || input.isSubagent) return null
    const sessionKey = input.sessionKey.trim()
    if (!sessionKey) return null

    const db = this.getDb()
    if (!db || this.isBreakerOpen() || this.inFlightSessions.has(sessionKey)) {
      return null
    }

    const settings = this.resolveSettings()
    if (!settings.enabled || !this.utilityModel.isConfigured()) return null

    const nowMs = this.now()
    const sessionState = readSessionState(db, sessionKey)
    if (!sessionState.ok || sessionState.silenced) return null

    const quiet = readMetaInt(db, META_KEY_QUIET_UNTIL_MS)
    if (!quiet.ok || (quiet.value > 0 && nowMs < quiet.value)) return null

    const totalTools = countSettledToolCalls(input.messages)
    if (totalTools < FRICTION_MIN_TOOL_CALLS) return null
    const friction = detectSessionFrictionSignals(input.messages)
    const effectiveMinTools = friction.hasFriction
      ? Math.min(settings.minToolCalls, FRICTION_MIN_TOOL_CALLS)
      : settings.minToolCalls
    if (totalTools < effectiveMinTools) return null
    if (sessionState.lastAnalyzedTools > 0) {
      const fresh = totalTools - sessionState.lastAnalyzedTools
      const needed = Math.max(effectiveMinTools, sessionState.lastAnalyzedTools)
      if (fresh < needed) return null
    }

    const summary = buildSkillConversationSummary(input.messages)
    if (!summary) return null
    const frictionHints = friction.hasFriction
      ? friction.summaryLines
      : undefined

    this.inFlightSessions.add(sessionKey)
    const abort = new AbortController()
    this.activeAborts.add(abort)

    try {
      const existingSkills = listPersonalSkills(this.installerOptions)
      const judgePrompt = buildSkillAnalysisPrompt({
        summary,
        toolCallCount: totalTools,
        existingSkills,
        frictionHints,
      })
      const judgeRes = await this.utilityModel.generateDetailed({
        system: judgePrompt.system,
        prompt: judgePrompt.prompt,
        maxOutputTokens: SKILL_JUDGE_MAX_TOKENS,
        timeoutMs: SKILL_JUDGE_TIMEOUT_MS,
        signal: abort.signal,
      })
      if (this.disposed || abort.signal.aborted) return null
      if (!judgeRes.ok) {
        if (judgeRes.reason === 'error' || judgeRes.reason === 'timeout') {
          this.recordProviderFailure()
        }
        return null
      }

      const parsedJudge = parseFirstJsonObject(judgeRes.text)
      if (!parsedJudge) {
        this.recordProviderFailure()
        return null
      }

      if (parsedJudge.worthy !== true) {
        this.consecutiveErrors = 0
        this.pausedUntil = 0
        stampAnalyzedTools(db, sessionKey, totalTools, this.now())
        return null
      }

      const rawSlug =
        typeof parsedJudge.skillName === 'string'
          ? parsedJudge.skillName.trim().toLowerCase()
          : ''
      const rawDescription =
        typeof parsedJudge.skillDescription === 'string'
          ? parsedJudge.skillDescription.trim()
          : ''
      const reasoning =
        typeof parsedJudge.reasoning === 'string'
          ? parsedJudge.reasoning.trim()
          : ''
      const rawExisting =
        typeof parsedJudge.existingSkillToUpdate === 'string'
          ? parsedJudge.existingSkillToUpdate.trim().toLowerCase()
          : ''

      const matchedExisting =
        (rawExisting
          ? existingSkills.find((s) => s.name.toLowerCase() === rawExisting)
          : undefined) ??
        (rawSlug
          ? existingSkills.find((s) => s.name.toLowerCase() === rawSlug)
          : undefined)

      const targetSlug = matchedExisting?.name ?? rawSlug
      if (!isValidSkillSlug(targetSlug) || !rawDescription) {
        this.consecutiveErrors = 0
        this.pausedUntil = 0
        stampAnalyzedTools(db, sessionKey, totalTools, this.now())
        return null
      }

      const existingRead = matchedExisting
        ? readPersonalSkillContent(matchedExisting.name, this.installerOptions)
        : null
      const action: SkillSuggestionAction = matchedExisting
        ? 'updated'
        : 'created'

      const authorPrompt = buildSkillGenerationPrompt({
        summary,
        skillName: targetSlug,
        skillDescription: rawDescription,
        existingSkillToUpdate: matchedExisting?.name ?? null,
        existingContent: existingRead?.content ?? null,
        frictionHints,
      })
      const authorRes = await this.utilityModel.generateDetailed({
        system: authorPrompt.system,
        prompt: authorPrompt.prompt,
        maxOutputTokens: SKILL_AUTHOR_MAX_TOKENS,
        timeoutMs: SKILL_AUTHOR_TIMEOUT_MS,
        signal: abort.signal,
      })
      if (this.disposed || abort.signal.aborted) return null
      if (!authorRes.ok) {
        if (authorRes.reason === 'error' || authorRes.reason === 'timeout') {
          this.recordProviderFailure()
        }
        return null
      }

      this.consecutiveErrors = 0
      this.pausedUntil = 0

      const sanitized = sanitizeSkillMarkdownFrontmatter(
        stripOuterMarkdownFence(authorRes.text),
      )
      const validated = parseAndValidateSkillMarkdown(sanitized, targetSlug)
      if (!validated.ok) {
        stampAnalyzedTools(db, sessionKey, totalTools, this.now())
        return null
      }

      // Re-read settings and session/backoff state after async LLM calls so
      // mid-flight opt-out or dismissal is honored strictly before writing.
      const latestSettings = this.resolveSettings()
      if (!latestSettings.enabled) return null
      const freshSession = readSessionState(db, sessionKey)
      if (!freshSession.ok || freshSession.silenced) return null
      const freshQuiet = readMetaInt(db, META_KEY_QUIET_UNTIL_MS)
      if (
        !freshQuiet.ok ||
        (freshQuiet.value > 0 && this.now() < freshQuiet.value)
      ) {
        return null
      }

      const createdAt = this.now()
      const id = `skill_${randomUUID()}`
      let status: SkillSuggestionStatus = 'pending'
      let finalAction: SkillSuggestionAction = action
      let existingPath: string | null = existingRead?.path ?? null
      let syncedEngines: string[] | undefined
      let installError: string | null = null
      let resetBackoff = false

      if (latestSettings.autoSave) {
        const installed = installPersonalSkill(
          {
            name: targetSlug,
            content: sanitized,
            allowUpdate: action === 'updated',
          },
          this.installerOptions,
        )
        if (installed.ok) {
          status = 'accepted'
          finalAction = installed.action
          existingPath = installed.path
          syncedEngines = installed.syncedEngines
          resetBackoff = true
        } else {
          status = 'pending'
          installError = installed.error ?? 'Failed to install personal skill.'
        }
      }

      const record = runImmediateTransaction(db, () => {
        stampAnalyzedTools(db, sessionKey, totalTools, createdAt)
        if (resetBackoff) {
          writeMetaInt(db, META_KEY_DISMISS_STREAK, 0)
          writeMetaInt(db, META_KEY_QUIET_UNTIL_MS, 0)
        }
        return insertSuggestionAndPrune(
          db,
          {
            id,
            sessionKey,
            terminal: input.terminal,
            turnId: input.turnId,
            status,
            action: finalAction,
            skillName: validated.name,
            skillDescription: validated.description,
            reasoning,
            content: sanitized,
            existingPath,
            syncedEngines,
            error: installError,
            createdAt,
            updatedAt: createdAt,
          },
          this.maxSuggestions,
        )
      })

      this.onSuggestionUpdate?.({
        terminal: input.terminal,
        suggestion: record,
      })
      return record
    } finally {
      this.activeAborts.delete(abort)
      this.inFlightSessions.delete(sessionKey)
    }
  }

  private loadSuggestionForAction(
    id: string,
    scope?: SkillSuggestionActionScope,
  ):
    | {
        ok: true
        db: DatabaseSync
        row: NonNullable<ReturnType<typeof readSuggestionRow>>
        targetTerminal: string
      }
    | { ok: false; result: SkillSuggestionActionResult } {
    const db = this.getDb()
    if (!db) {
      return {
        ok: false,
        result: { ok: false, error: 'Skill extraction store is unavailable.' },
      }
    }
    const row = readSuggestionRow(db, id)
    if (!row) {
      return {
        ok: false,
        result: { ok: false, error: `Skill suggestion "${id}" was not found.` },
      }
    }
    const reqTerminal = scope?.terminal?.trim()
    const reqSessionKey = scope?.sessionKey?.trim()
    if (reqTerminal || reqSessionKey) {
      const terminalMatches = Boolean(
        reqTerminal && row.terminal_address === reqTerminal,
      )
      const sessionMatches = Boolean(
        reqSessionKey && row.session_key === reqSessionKey,
      )
      if (!terminalMatches && !sessionMatches) {
        return {
          ok: false,
          result: {
            ok: false,
            error: `Skill suggestion "${id}" does not belong to terminal "${reqTerminal ?? ''}".`,
          },
        }
      }
    }
    return {
      ok: true,
      db,
      row,
      targetTerminal: reqTerminal || row.terminal_address,
    }
  }

  private commitSuggestionMutation(
    db: DatabaseSync,
    id: string,
    fallbackRow: NonNullable<ReturnType<typeof readSuggestionRow>>,
    mutate: () => void,
    ok = true,
    errorText?: string,
  ): SkillSuggestionActionResult {
    try {
      const record = runImmediateTransaction(db, () => {
        mutate()
        return suggestionRowToRecord(readSuggestionRow(db, id) ?? fallbackRow)
      })
      this.onSuggestionUpdate?.({
        terminal: record.terminal,
        suggestion: record,
      })
      return ok
        ? { ok: true, suggestion: record }
        : { ok: false, suggestion: record, error: errorText }
    } catch (error) {
      return {
        ok: false,
        error:
          error instanceof Error ? error.message : (errorText ?? String(error)),
      }
    }
  }

  acceptSuggestion(
    id: string,
    scope?: SkillSuggestionActionScope,
  ): SkillSuggestionActionResult {
    const loaded = this.loadSuggestionForAction(id, scope)
    if (!loaded.ok) return loaded.result
    const { db, row, targetTerminal } = loaded
    if (row.status === 'accepted') {
      return { ok: true, suggestion: suggestionRowToRecord(row) }
    }
    if (row.status === 'dismissed') {
      return {
        ok: false,
        suggestion: suggestionRowToRecord(row),
        error: 'Cannot accept a dismissed skill suggestion.',
      }
    }

    const installed = installPersonalSkill(
      {
        name: row.skill_name,
        content: row.content,
        allowUpdate: row.action === 'updated' || Boolean(row.existing_path),
      },
      this.installerOptions,
    )
    const updatedAt = this.now()
    if (!installed.ok) {
      const errMsg = installed.error ?? 'Failed to install personal skill.'
      return this.commitSuggestionMutation(
        db,
        id,
        row,
        () => {
          db.prepare(
            `UPDATE suggestions
             SET terminal_address = ?, error = ?, updated_at = ?
             WHERE id = ?`,
          ).run(targetTerminal, errMsg, updatedAt, id)
        },
        false,
        errMsg,
      )
    }

    return this.commitSuggestionMutation(db, id, row, () => {
      db.prepare(
        `UPDATE suggestions
         SET terminal_address = ?,
             status = 'accepted',
             action = ?,
             existing_path = ?,
             synced_engines_json = ?,
             error = NULL,
             updated_at = ?
         WHERE id = ?`,
      ).run(
        targetTerminal,
        installed.action,
        installed.path,
        JSON.stringify(installed.syncedEngines),
        updatedAt,
        id,
      )
      writeMetaInt(db, META_KEY_DISMISS_STREAK, 0)
      writeMetaInt(db, META_KEY_QUIET_UNTIL_MS, 0)
    })
  }

  dismissSuggestion(
    id: string,
    scope?: SkillSuggestionActionScope,
  ): SkillSuggestionActionResult {
    const loaded = this.loadSuggestionForAction(id, scope)
    if (!loaded.ok) return loaded.result
    const { db, row, targetTerminal } = loaded
    if (row.status === 'dismissed') {
      return { ok: true, suggestion: suggestionRowToRecord(row) }
    }
    if (row.status === 'accepted') {
      return {
        ok: false,
        suggestion: suggestionRowToRecord(row),
        error: 'Cannot dismiss an already accepted skill suggestion.',
      }
    }

    const updatedAt = this.now()
    return this.commitSuggestionMutation(db, id, row, () => {
      const prevSession = readSessionState(db, row.session_key)
      const alreadySilenced = prevSession.ok && prevSession.silenced
      db.prepare(
        `UPDATE suggestions
         SET terminal_address = ?, status = 'dismissed', updated_at = ?
         WHERE id = ?`,
      ).run(targetTerminal, updatedAt, id)

      markSessionSilenced(db, row.session_key, updatedAt)

      if (!alreadySilenced) {
        const prevStreak = readMetaInt(db, META_KEY_DISMISS_STREAK)
        const nextStreak = (prevStreak.ok ? prevStreak.value : 0) + 1
        const backoffDays =
          SKILL_EXTRACTION_QUIET_DAYS[
            Math.min(nextStreak, SKILL_EXTRACTION_QUIET_DAYS.length) - 1
          ]!
        writeMetaInt(db, META_KEY_DISMISS_STREAK, nextStreak)
        writeMetaInt(
          db,
          META_KEY_QUIET_UNTIL_MS,
          updatedAt + backoffDays * MS_PER_DAY,
        )
      }
    })
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const abort of this.activeAborts) {
      abort.abort()
    }
    this.activeAborts.clear()
    this.inFlightSessions.clear()
    if (this.db) {
      try {
        this.db.close()
      } catch {
        // Ignore close errors during shutdown.
      }
      this.db = null
    }
  }

  private recordProviderFailure(): void {
    this.consecutiveErrors++
    if (this.consecutiveErrors >= this.breakerThreshold) {
      this.pausedUntil = this.now() + this.breakerPauseMs
      this.consecutiveErrors = 0
    }
  }
}
