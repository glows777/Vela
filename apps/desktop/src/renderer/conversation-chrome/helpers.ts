/**
 * Shared pure conversation, engine, path, time, worktree, and presence helpers
 * consumed by both `renderer/herdr/` and `renderer/projects/`.
 */

import { useEffect, useState } from 'react'
import { type HerdrTerminal, normalizeHerdrEngine } from '../../shared/herdr.ts'
import { pathBasename } from '../../shared/herdr-projectors/terminal-classify.ts'
import type { HerdrWorktreeInspection } from '../../shared/herdr-worktree.ts'
import {
  createTranslator,
  type TranslateFn,
} from '../../shared/i18n/translate.ts'
import { getLocaleState } from '../i18n.tsx'

export type HerdrViewMode = 'chat' | 'terminal'

const ENGINE_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  claude: 'claude',
  codex: 'codex',
  pi: 'pi',
  agy: 'agy',
  vela: 'vela',
}

const ASSISTANT_LABELS: Readonly<Record<string, string>> = {
  claude: 'Claude',
  agy: 'Antigravity',
  pi: 'pi',
  codex: 'Codex',
  vela: 'Vela',
}

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS
const DEFAULT_BRANCH_NAMES = new Set(['main', 'master', 'HEAD'])

/** Resolves the display label for an assistant engine in rendered messages. */
export function herdrAssistantLabel(engine: string): string {
  const normalized = normalizeHerdrEngine(engine) ?? engine.trim().toLowerCase()
  return ASSISTANT_LABELS[normalized] ?? (engine.trim() || 'Agent')
}

/** Resolves the normalized engine identifier for a Herdr terminal (or `undefined` if unknown). */
export function detectHerdrTerminalEngine(
  terminal: HerdrTerminal,
): string | undefined {
  return (
    normalizeHerdrEngine(terminal.status?.app) ??
    normalizeHerdrEngine(terminal.engine) ??
    normalizeHerdrEngine(terminal.foreground?.name) ??
    normalizeHerdrEngine(terminal.argv[0]) ??
    undefined
  )
}

/** Formats the read-only bottom-left engine summary shown in the Composer toolbar. */
export function formatHerdrEngineLabel(
  terminal: HerdrTerminal,
  t: TranslateFn = createTranslator(getLocaleState().locale),
): string {
  const raw =
    normalizeHerdrEngine(terminal.status?.app) ??
    normalizeHerdrEngine(terminal.engine) ??
    normalizeHerdrEngine(terminal.foreground?.name)
  const label = raw ? (ENGINE_DISPLAY_NAMES[raw] ?? raw) : 'agent'
  return t('herdr.engine.viaHerdrCore', { engine: label })
}

/** Sanitizes an attachment filename into a plain filename accepted by `terminal.put`. */
export function sanitizePutFilename(name: string): string {
  const base = pathBasename(name)
    // biome-ignore lint/suspicious/noControlCharactersInRegex: strip NUL and C0 controls from filenames
    .replace(/[\x00-\x1f\x7f/\\]/g, '_')
    .trim()
  if (!base || base === '.' || base === '..') return 'attachment'
  return base.slice(0, 200)
}

/** Formats an elapsed duration in seconds/minutes (`0s`, `1s`, …, `1m 5s`). */
export function formatHerdrElapsed(
  ms: number,
  t: TranslateFn = createTranslator(getLocaleState().locale),
): string {
  const secs = Math.max(0, Math.floor(ms / 1000))
  if (secs < 60) return t('herdr.time.elapsedSec', { secs })
  const mins = Math.floor(secs / 60)
  const rem = secs % 60
  return rem > 0
    ? t('herdr.time.elapsedMinSec', { mins, secs: rem })
    : t('herdr.time.elapsedMin', { mins })
}

/** Formats a shortened cwd path for topbar subtitles and project badges. */
export function formatHerdrCwd(cwd: string): string {
  if (!cwd) return ''
  const parts = cwd.replaceAll('\\', '/').split('/').filter(Boolean)
  if (parts.length <= 2) return cwd
  return `…/${parts.slice(-2).join('/')}`
}

/** Formats a compact relative timestamp (`now`, `3m`, `2h`, `4d`). */
export function formatHerdrRelativeTime(
  tsMs: number,
  now = Date.now(),
  t: TranslateFn = createTranslator(getLocaleState().locale),
): string {
  const diffMs = Math.max(0, now - tsMs)
  if (diffMs < MINUTE_MS) return t('herdr.sort.time.now')
  if (diffMs < HOUR_MS)
    return t('herdr.sort.time.minutes', {
      count: Math.floor(diffMs / MINUTE_MS),
    })
  if (diffMs < DAY_MS)
    return t('herdr.sort.time.hours', { count: Math.floor(diffMs / HOUR_MS) })
  return t('herdr.sort.time.days', { count: Math.floor(diffMs / DAY_MS) })
}

/** True when a worktree inspection should also query GitHub PR/CI status. */
export function shouldQueryPrForInspection(
  inspection: HerdrWorktreeInspection,
): boolean {
  if (!inspection.isGitRepo || !inspection.branchName) return false
  if (inspection.isWorktree) return true
  if (inspection.defaultBranch) {
    return inspection.branchName !== inspection.defaultBranch
  }
  return !DEFAULT_BRANCH_NAMES.has(inspection.branchName)
}

/** Delays surfacing a cold-load spinner so fast local/warm-daemon switches paint silently without flash. */
export function useDelayedFlag(
  active: boolean,
  delayMs: number,
  resetKey: string,
): boolean {
  const [shown, setShown] = useState(false)
  const [trackedKey, setTrackedKey] = useState(resetKey)

  if (trackedKey !== resetKey) {
    setTrackedKey(resetKey)
    if (shown) setShown(false)
  }

  useEffect(() => {
    void resetKey
    if (!active) {
      setShown(false)
      return
    }
    setShown(false)
    const timer = setTimeout(() => setShown(true), delayMs)
    return () => clearTimeout(timer)
  }, [active, delayMs, resetKey])

  return active && shown
}
