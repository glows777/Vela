/**
 * Compatibility facade over `screen-state/` for Herdr CLI prompt delivery
 * (`submit-guard.ts`, `startup-readiness.ts`, `native-queue*.ts`, `shell-rest.ts`):
 * preserves all exported screen-inspection helpers while delegating every
 * predicate to the single memoized `TerminalScreenState` classifier.
 */

import { normalizeHerdrEngine } from '../../shared/herdr.ts'
import { inspectTerminalScreen, prepareScreen } from './screen-state/index.ts'
import {
  extractClaudeBox,
  extractCodexBox,
  extractGrokBox,
  isPlaceholderForEngine,
  matchesComposerHeldText,
  type SubmitGuardEngine,
} from './submit-composer-extract.ts'

export function toSubmitGuardEngine(
  raw: string | null | undefined,
): SubmitGuardEngine | null {
  const norm = normalizeHerdrEngine(raw)
  if (!norm) return null
  if (norm === 'claude' || norm === 'codex' || norm === 'grok') return norm
  if (norm === 'pi' || norm === 'omp') return 'pi'
  return null
}

/**
 * True when `agy`'s live input box is visible at the bottom of the screen
 * (with no `┃` subagent approval bar and no modal/trust dialog replacing the box).
 */
export function isAgyInputBoxShows(screen: string): boolean {
  if (!screen) return false
  return inspectTerminalScreen({ screen, engine: 'agy' }).facts
    .agyInputBoxVisible
}

/** True when an interactive model/thinking/command picker overlay is open. */
export function isPickerOpen(screen: string): boolean {
  if (!screen) return false
  return inspectTerminalScreen({ screen }).facts.pickerOpen
}

/**
 * True when `pi` / `omp` has a left-open model or thinking selector that is safe
 * to auto-dismiss with `Esc` before sending a normal prompt (never true on
 * approval or user-question dialogs).
 */
export function isPiDismissiblePickerOpen(screen: string): boolean {
  if (!screen) return false
  return inspectTerminalScreen({ screen, engine: 'pi' }).facts
    .piDismissiblePickerOpen
}

/** True when Claude Code's terminal is on a sign-in step that a GUI prompt would clobber. */
export function isClaudeSigningIn(screen: string): boolean {
  if (!screen) return false
  return inspectTerminalScreen({ screen, engine: 'claude' }).facts
    .claudeSigningIn
}

/**
 * True when Codex's `"Resume paused goal?"` popup sits over or above its composer
 * while no turn is actively running (`esc to interrupt`).
 */
export function isCodexGoalPromptOpen(screen: string): boolean {
  if (!screen) return false
  return inspectTerminalScreen({ screen, engine: 'codex' }).facts
    .codexGoalPromptOpen
}

/** True when the bottom of the screen shows an active approval, choice, confirmation, or login dialog. */
export function waitsOnPerson(screen: string): boolean {
  if (!screen) return false
  return inspectTerminalScreen({ screen }).facts.waitsOnPerson
}

/** True when the screen shows an open approval dialog, confirmation, login step, Codex goal popup, or interactive picker. */
export function isScreenBlockedOrModal(screen: string): boolean {
  if (!screen) return false
  const { facts } = inspectTerminalScreen({ screen })
  return facts.waitsOnPerson || facts.pickerOpen || facts.codexGoalPromptOpen
}

/** Extracts text inside Claude Code's `❯` composer box, or `null` if absent. */
export function extractClaudeComposer(screen: string): string | null {
  if (!screen) return null
  const prepared = prepareScreen(screen)
  return extractClaudeBox(prepared.cleanRows, prepared.rawRows)?.text ?? null
}

/** Extracts text inside Codex CLI's `›` composer box, or `null` if absent. */
export function extractCodexComposer(screen: string): string | null {
  if (!screen) return null
  const prepared = prepareScreen(screen)
  return extractCodexBox(prepared.cleanRows, prepared.rawRows)?.text ?? null
}

/** Extracts text inside Grok Build's rounded `❯` composer box, or `null` if absent. */
export function extractGrokComposer(screen: string): string | null {
  if (!screen) return null
  const prepared = prepareScreen(screen)
  return extractGrokBox(prepared.cleanRows, prepared.rawRows)?.text ?? null
}

/** Extracts text inside `pi`'s boxed editor composer, or `null` if absent or blocked. */
export function extractPiComposer(screen: string): string | null {
  if (!screen) return null
  return (
    inspectTerminalScreen({ screen, engine: 'pi' }).facts.composer?.text ?? null
  )
}

/**
 * Reports whether the CLI composer box still holds `text` (or a `[Image #N]` / `[Pasted Content]` /
 * `[paste #N]` placeholder), returning `false` when the box is empty, dimmed, or behind a modal/approval dialog.
 */
export function composerHolds(
  screen: string,
  text: string,
  engine?: string | null,
): boolean {
  if (!screen || !text.trim()) return false
  const { facts } = inspectTerminalScreen({ screen, engine })
  if (facts.waitsOnPerson || facts.pickerOpen || facts.codexGoalPromptOpen) {
    return false
  }
  const box = facts.composer
  if (!box?.text || box.dimmed) return false
  if (isPlaceholderForEngine(box.text, box.engine)) return false
  return matchesComposerHeldText(box, text)
}

/**
 * Returns non-placeholder user-typed CLI draft text sitting in the agent's input box,
 * or `""` when empty, dimmed placeholder, unsupported engine, or a modal/dialog is open.
 */
export function composerDraft(
  agent: string | null | undefined,
  screen: string,
): string {
  const engine = toSubmitGuardEngine(agent)
  if (!engine || !screen) return ''
  return inspectTerminalScreen({ screen, engine }).facts.draft
}
