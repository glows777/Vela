/**
 * Declarative 5-engine screen rule table (`agy`, `claude`, `codex`, `pi`, `vela`
 * plus `grok`, `shell`, `unknown`), engine-specific sign-in/overlay/composer
 * detectors, and unified blocking-dialog classification on `PreparedScreen`.
 */

import { hasAgySubagentApprovalRow } from '../approval-prompt-helpers.ts'
import {
  findCodexComposerRange,
  inputBoxBelow,
  inputBoxShowsLines,
  isInsideLiveInputBox,
  MAX_INPUT_BOX_SPAN,
  PI_RULE_ROW_RE,
  RULE_ROW_RE,
} from '../live-input-box.ts'
import {
  type ExtractedComposer,
  extractClaudeBox,
  extractCodexBox,
  extractGrokBox,
  extractPiBoxUnchecked,
  type SubmitGuardEngine,
} from '../submit-composer-extract.ts'
import type { PreparedScreen } from './prepared.ts'
import {
  CODEX_TURN_RUNS_RE,
  hasConfirmPromptOn,
  hasCredentialPromptOn,
  hasNumberedApprovalOn,
  hasNumberedCursorMenuOn,
  hasShellContinuationPromptOn,
  hasUnnumberedChoiceOn,
  isFolderTrustOn,
} from './rules.ts'
import type {
  BlockingDialogKind,
  DismissibleOverlayKind,
  ScreenEngine,
  WorkingSignal,
} from './types.ts'

const CLAUDE_SIGNIN_MENU_RE = /^[ \t]*select login method:[ \t]*$/i
const CLAUDE_SIGNIN_CODE_RE = /^[ \t]*paste code here if prompted\b/i
const CLAUDE_PRESS_ENTER_RE =
  /^[ \t]*(?:login successful\.\s+)?press (?:enter|return) to continue(?:…|\.{3})?[ \t]*$/i

const CODEX_SIGNIN_STRONG_RE =
  /(?:choose how you want to use codex\b|sign in with chatgpt\b|log in with chatgpt\b|provide your own api key\b|sign in with (?:an?\s+)?api key\b|finish signing in (?:in|via) your browser\b|open this url in your browser to sign in\b)/i
const CODEX_WELCOME_RE = /\bwelcome to codex\b/i
const CODEX_AUTH_CHOICE_RE = /\b(?:chatgpt|api key|sign in|log in)\b/i

const AGY_SIGNIN_RE =
  /(?:sign in with google\b|log in to antigravity\b|select login method:|open this url in your browser to sign in\b)/i
const PI_VELA_SIGNIN_RE =
  /(?:select a provider to log in\b|no api key found\b|enter your api key\b|paste authorization code\b)/i

const LIMIT_MENU_ROW_RE =
  /^[ \t]*(?:[❯›>][ \t]*)?([0-9]{1,2})[.)][ \t]+stop and wait\b.*\blimit\b/i
const NEXT_NUMBERED_ROW_RE = /^[ \t]*(?:[❯›>][ \t]*)?[0-9]{1,2}[.)][ \t]+\S/

const GOAL_PROMPT_TITLE_RE = /\bResume paused goal\?[ \t]*$/
const GOAL_PROMPT_RESUME_RE =
  /^[ \t]*(?:([❯›>])[ \t]*)?1[.)][ \t]+Resume goal\b/
const GOAL_PROMPT_LEAVE_RE =
  /^[ \t]*(?:([❯›>])[ \t]*)?2[.)][ \t]+Leave paused\b/

const CODEX_FOOT_NON_EMPTY_ROWS = 12
const HELD_BANNER_LEAD_RE =
  /(?:🔒\s*)?this conversation is open in another (?:app|window|client|session)\b/i
const HELD_NOTE_RE =
  /(?:🔒\s*)?this conversation is open in another (?:app|window|client|session)\b.*?(?:\bclose it there and press r to continue here\b|\br\s+to\s+retry\b.*?\bf\s+to\s+fork\b|\bpress\s+r\s+to\s+(?:continue|retry|take\s*over)\b)/i
const HELD_RETRY_FORK_QUIT_RE =
  /\br\s+to\s+retry\b.*?\bf\s+to\s+fork\b.*?\bq\s+to\s+quit\b/i
const CODEX_INPUT_ROW_RE = /^[ \t]*[❯›>](?:[ \t]|$)/m
const AGY_MODEL_GO_BACK_RE = /^Keyboard:.*\besc\s+Go Back\b/im

export const PI_SPINNER_ROW_RE = /^\s*(?:[─━]{1,2}\s+)?[⠀-⣿]\s/
const PI_RETRYING_RE = /^\s*(?:[─━]{1,2}\s+)?[⠀-⣿]\s+Retrying \(\d+\/\d+\)/m

function isRowInsidePiRuleBox(
  prepared: PreparedScreen,
  rowIndex: number,
): boolean {
  const rows = prepared.ownRows
  if (rowIndex <= 0 || rowIndex >= rows.length - 1) return false
  let top = -1
  for (
    let i = rowIndex - 1;
    i >= 0 && rowIndex - i <= MAX_INPUT_BOX_SPAN;
    i--
  ) {
    if (PI_RULE_ROW_RE.test(rows[i]!)) {
      top = i
      break
    }
  }
  if (top < 0) return false
  let bottom = -1
  for (
    let i = rowIndex + 1;
    i < rows.length && i - top <= MAX_INPUT_BOX_SPAN;
    i++
  ) {
    if (RULE_ROW_RE.test(rows[i]!)) {
      bottom = i
      break
    }
  }
  if (bottom < 0) return false
  // Ensure the bottom rule sits near the bottom footer of the terminal (not mid-scrollback).
  let nonEmptyBelow = 0
  for (let i = bottom + 1; i < rows.length; i++) {
    if (rows[i]!.trim()) nonEmptyBelow++
  }
  return nonEmptyBelow <= 6
}

function isRowInsideAnyComposer(
  prepared: PreparedScreen,
  rowIndex: number,
): boolean {
  return (
    isInsideLiveInputBox(prepared.ownRows, rowIndex, rowIndex, -1) ||
    isRowInsidePiRuleBox(prepared, rowIndex)
  )
}

export type EngineScreenRule = {
  readonly engine: ScreenEngine
  readonly startupGuarded: boolean
  readonly usesPiStillnessStartup: boolean
  readonly allowBorderlessCodexBox: boolean
  readonly composerEngine: SubmitGuardEngine | null
  readonly detectSignIn: (prepared: PreparedScreen) => boolean
  readonly detectWorkingSignal: (
    prepared: PreparedScreen,
  ) => WorkingSignal | null
}

export function isAgyInputBoxOn(prepared: PreparedScreen): boolean {
  return (
    prepared.nonEmptyOwn.length > 0 &&
    inputBoxShowsLines(prepared.ownRows, { allowBorderlessCodex: false })
  )
}

export function isAgyModelGoBackOn(prepared: PreparedScreen): boolean {
  return prepared.nonEmptyOwn.some((row) => AGY_MODEL_GO_BACK_RE.test(row.text))
}

export function isClaudeSigningInOn(prepared: PreparedScreen): boolean {
  const rows = prepared.ownRows
  let seen = 0
  for (let i = rows.length - 1; i >= 0 && seen < 10; i--) {
    const row = rows[i]!
    if (!row.trim()) continue
    seen++
    if (CLAUDE_PRESS_ENTER_RE.test(row) && seen === 1) return true
    if (CLAUDE_SIGNIN_MENU_RE.test(row) || CLAUDE_SIGNIN_CODE_RE.test(row)) {
      return !inputBoxBelow(rows, i) && !isRowInsideAnyComposer(prepared, i)
    }
  }
  return false
}

export function isCodexSigningInOn(prepared: PreparedScreen): boolean {
  if (prepared.nonEmptyOwn.length === 0) return false
  const bottom = prepared.nonEmptyOwn.slice(-24)
  if (bottom.some((row) => CODEX_TURN_RUNS_RE.test(row.text))) return false
  if (findCodexComposerRange(prepared.ownRows, 0) !== null) return false
  if (inputBoxShowsLines(prepared.ownRows, { allowBorderlessCodex: false })) {
    return false
  }

  let welcomeIdx = -1
  let sawAuthChoice = false
  for (const row of bottom) {
    if (isRowInsideAnyComposer(prepared, row.index)) continue
    if (CODEX_SIGNIN_STRONG_RE.test(row.text)) {
      return !inputBoxBelow(prepared.ownRows, row.index)
    }
    if (welcomeIdx < 0 && CODEX_WELCOME_RE.test(row.text)) {
      welcomeIdx = row.index
    } else if (welcomeIdx >= 0 && CODEX_AUTH_CHOICE_RE.test(row.text)) {
      sawAuthChoice = true
    }
  }
  return (
    welcomeIdx >= 0 &&
    sawAuthChoice &&
    !inputBoxBelow(prepared.ownRows, welcomeIdx)
  )
}

function isAgySigningInOn(prepared: PreparedScreen): boolean {
  if (prepared.nonEmptyOwn.length === 0 || isAgyInputBoxOn(prepared)) {
    return false
  }
  return prepared.nonEmptyOwn
    .slice(-20)
    .some(
      (row) =>
        AGY_SIGNIN_RE.test(row.text) &&
        !inputBoxBelow(prepared.ownRows, row.index) &&
        !isRowInsideAnyComposer(prepared, row.index),
    )
}

function isPiOrVelaSigningInOn(prepared: PreparedScreen): boolean {
  if (
    prepared.nonEmptyOwn.length === 0 ||
    extractPiBoxUnchecked(prepared.cleanRows, prepared.rawRows) !== null
  ) {
    return false
  }
  return prepared.nonEmptyOwn
    .slice(-16)
    .some(
      (row) =>
        PI_VELA_SIGNIN_RE.test(row.text) &&
        !inputBoxBelow(prepared.ownRows, row.index) &&
        !isRowInsideAnyComposer(prepared, row.index),
    )
}

export function isCodexGoalPromptOn(prepared: PreparedScreen): boolean {
  const rows = prepared.ownRows
  for (let i = rows.length - 1; i >= 0; i--) {
    const leave = GOAL_PROMPT_LEAVE_RE.exec(rows[i]!)
    if (!leave) continue
    for (let j = i - 1; j >= Math.max(0, i - 4); j--) {
      const resume = GOAL_PROMPT_RESUME_RE.exec(rows[j]!)
      if (!resume) continue
      if (Boolean(resume[1]) === Boolean(leave[1])) return false
      for (let k = j - 1; k >= Math.max(0, j - 16); k--) {
        if (GOAL_PROMPT_TITLE_RE.test(rows[k]!)) {
          return !CODEX_TURN_RUNS_RE.test(rows.slice(i).join('\n'))
        }
      }
      return false
    }
    return false
  }
  return false
}

export function hasCodexFootPromptRowOn(prepared: PreparedScreen): boolean {
  return prepared.nonEmptyOwn
    .slice(-CODEX_FOOT_NON_EMPTY_ROWS)
    .some((row) => CODEX_INPUT_ROW_RE.test(row.text))
}

export function isCodexHeldElsewhereOn(prepared: PreparedScreen): boolean {
  const foot = prepared.nonEmptyOwn.slice(-CODEX_FOOT_NON_EMPTY_ROWS)
  for (let i = foot.length - 1; i >= 0; i--) {
    const rowText = foot[i]!.text
    if (CODEX_INPUT_ROW_RE.test(rowText)) return false
    if (
      rowText.includes('🔒') ||
      HELD_BANNER_LEAD_RE.test(rowText) ||
      /\br\s+to\s+retry\b/i.test(rowText)
    ) {
      const tail = foot
        .slice(i)
        .map((row) => row.text)
        .join('\n')
      const flat = tail.replace(/\s+/g, ' ')
      if (HELD_NOTE_RE.test(flat) || HELD_RETRY_FORK_QUIT_RE.test(flat)) {
        return true
      }
    }
  }
  return false
}

export function isPiRetryingOn(prepared: PreparedScreen): boolean {
  return prepared.nonEmptyOwn.some((row) => PI_RETRYING_RE.test(row.text))
}

export function isPiSpinnerOn(prepared: PreparedScreen): boolean {
  return prepared.nonEmptyOwn.some((row) => PI_SPINNER_ROW_RE.test(row.text))
}

export function waitsOnPersonOn(
  prepared: PreparedScreen,
  engine: ScreenEngine = 'unknown',
): boolean {
  if (prepared.nonEmptyOwn.length === 0) return false
  const signIn =
    engine === 'unknown'
      ? isClaudeSigningInOn(prepared) || isCodexSigningInOn(prepared)
      : ENGINE_SCREEN_RULES[engine].detectSignIn(prepared)
  return (
    hasAgySubagentApprovalRow(prepared.ownRows) >= 0 ||
    hasNumberedApprovalOn(prepared) ||
    hasNumberedCursorMenuOn(prepared) ||
    hasConfirmPromptOn(prepared) ||
    hasUnnumberedChoiceOn(prepared) ||
    signIn
  )
}

export function isClaudeLimitMenuOn(prepared: PreparedScreen): boolean {
  const lines = prepared.ownRows
  if (lines.length === 0) return false
  let limitRow = -1
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 30); i--) {
    if (LIMIT_MENU_ROW_RE.test(lines[i]!)) {
      limitRow = i
      break
    }
  }
  if (limitRow < 0) return false
  if (inputBoxBelow(lines, limitRow) || inputBoxShowsLines(lines)) return false
  if (waitsOnPersonOn(prepared)) return true
  for (let j = limitRow + 1; j < Math.min(lines.length, limitRow + 8); j++) {
    if (NEXT_NUMBERED_ROW_RE.test(lines[j]!)) return true
  }
  return false
}

export function extractComposerForPrepared(
  prepared: PreparedScreen,
  engine: ScreenEngine,
  blockedOrModal: boolean,
): ExtractedComposer | null {
  const { cleanRows, rawRows } = prepared
  if (engine === 'claude') return extractClaudeBox(cleanRows, rawRows)
  if (engine === 'codex') return extractCodexBox(cleanRows, rawRows)
  if (engine === 'grok') return extractGrokBox(cleanRows, rawRows)
  if (engine === 'pi' || engine === 'vela') {
    return blockedOrModal ? null : extractPiBoxUnchecked(cleanRows, rawRows)
  }
  if (engine === 'agy' || engine === 'shell') return null
  return (
    extractClaudeBox(cleanRows, rawRows) ??
    extractCodexBox(cleanRows, rawRows) ??
    extractGrokBox(cleanRows, rawRows) ??
    (blockedOrModal ? null : extractPiBoxUnchecked(cleanRows, rawRows))
  )
}

export type DismissibleOverlayMatch = {
  readonly overlayKind: DismissibleOverlayKind
  readonly dismissKey: 'esc' | 'r'
  readonly reason: string
  readonly effectiveEngine: ScreenEngine
}

export function detectDismissibleOverlayOn(
  prepared: PreparedScreen,
  engine: ScreenEngine,
  flags: {
    claudeLimitMenuOpen: boolean
    codexHeldElsewhere: boolean
    codexGoalPromptOpen: boolean
    agyModelGoBack: boolean
    piDismissiblePickerOpen: boolean
  },
): DismissibleOverlayMatch | null {
  if (
    flags.claudeLimitMenuOpen &&
    (engine === 'claude' || engine === 'unknown')
  ) {
    return {
      overlayKind: 'claude_limit_menu',
      dismissKey: 'esc',
      reason: 'claude_limit_menu',
      effectiveEngine: engine === 'unknown' ? 'claude' : engine,
    }
  }
  if (
    flags.codexHeldElsewhere &&
    (engine === 'codex' || engine === 'unknown')
  ) {
    return {
      overlayKind: 'codex_open_elsewhere',
      dismissKey: 'r',
      reason: 'codex_open_elsewhere',
      effectiveEngine: engine === 'unknown' ? 'codex' : engine,
    }
  }
  if (
    flags.codexGoalPromptOpen &&
    (engine === 'codex' || engine === 'unknown')
  ) {
    return {
      overlayKind: 'codex_goal_prompt',
      dismissKey: 'esc',
      reason: 'codex_goal_prompt',
      effectiveEngine: engine === 'unknown' ? 'codex' : engine,
    }
  }
  if (flags.agyModelGoBack && (engine === 'agy' || engine === 'unknown')) {
    return {
      overlayKind: 'agy_model_picker',
      dismissKey: 'esc',
      reason: 'agy_model_picker',
      effectiveEngine: engine === 'unknown' ? 'agy' : engine,
    }
  }
  if (
    flags.piDismissiblePickerOpen &&
    (engine === 'pi' || engine === 'vela') &&
    prepared.nonEmptyOwn.length > 0
  ) {
    return {
      overlayKind: 'pi_picker',
      dismissKey: 'esc',
      reason: 'pi_picker',
      effectiveEngine: engine,
    }
  }
  return null
}

export type BlockingDialogMatch = {
  readonly dialogKind: BlockingDialogKind
  readonly reason: string
  readonly effectiveEngine: ScreenEngine
}

/**
 * Classifies the exact blocking dialog kind and reason for `prepared` under `engine`
 * so startup readiness and the delivery gate always name the actual engine and wait.
 */
export function detectBlockingDialogOn(
  prepared: PreparedScreen,
  engine: ScreenEngine,
  flags: {
    claudeSigningIn: boolean
    codexSigningIn: boolean
    pickerOpen: boolean
    screenDialog: boolean
  },
): BlockingDialogMatch | null {
  if (prepared.nonEmptyOwn.length === 0) return null
  const rule = ENGINE_SCREEN_RULES[engine]

  if (flags.claudeSigningIn && (engine === 'claude' || engine === 'unknown')) {
    return {
      dialogKind: 'sign_in',
      reason: 'claude_sign_in',
      effectiveEngine: engine === 'unknown' ? 'claude' : engine,
    }
  }
  if (flags.codexSigningIn && (engine === 'codex' || engine === 'unknown')) {
    return {
      dialogKind: 'sign_in',
      reason: 'codex_sign_in',
      effectiveEngine: engine === 'unknown' ? 'codex' : engine,
    }
  }
  if (
    engine !== 'claude' &&
    engine !== 'codex' &&
    rule.detectSignIn(prepared)
  ) {
    return {
      dialogKind: 'sign_in',
      reason: `${engine}_sign_in`,
      effectiveEngine: engine,
    }
  }
  if (hasAgySubagentApprovalRow(prepared.ownRows) >= 0) {
    return {
      dialogKind: 'approval',
      reason: 'agy_subagent_approval',
      effectiveEngine: engine === 'unknown' ? 'agy' : engine,
    }
  }
  if (hasNumberedApprovalOn(prepared)) {
    const trust = isFolderTrustOn(prepared)
    return {
      dialogKind: trust ? 'folder_trust' : 'approval',
      reason: trust ? 'folder_trust' : 'numbered_approval',
      effectiveEngine: engine,
    }
  }
  if (hasNumberedCursorMenuOn(prepared)) {
    const trust = isFolderTrustOn(prepared)
    return {
      dialogKind: trust ? 'folder_trust' : 'question',
      reason: trust ? 'folder_trust' : 'numbered_choice_menu',
      effectiveEngine: engine,
    }
  }
  if (hasConfirmPromptOn(prepared, true)) {
    const trust = isFolderTrustOn(prepared)
    return {
      dialogKind: trust ? 'folder_trust' : 'confirmation',
      reason: trust ? 'folder_trust' : 'confirmation_prompt',
      effectiveEngine: engine,
    }
  }
  if (hasCredentialPromptOn(prepared)) {
    return {
      dialogKind: 'credential',
      reason: 'credential_prompt',
      effectiveEngine: engine,
    }
  }
  if (hasUnnumberedChoiceOn(prepared)) {
    const trust = isFolderTrustOn(prepared)
    return {
      dialogKind: trust ? 'folder_trust' : 'question',
      reason: trust ? 'folder_trust' : 'unnumbered_choice',
      effectiveEngine: engine,
    }
  }
  if (engine === 'shell' && hasShellContinuationPromptOn(prepared)) {
    return {
      dialogKind: 'continuation',
      reason: 'continuation_prompt',
      effectiveEngine: 'shell',
    }
  }
  if (flags.pickerOpen) {
    return {
      dialogKind: 'picker',
      reason: 'picker_open',
      effectiveEngine: engine,
    }
  }
  if (flags.screenDialog) {
    const trust = isFolderTrustOn(prepared)
    return {
      dialogKind: trust ? 'folder_trust' : 'generic_dialog',
      reason: trust ? 'folder_trust' : 'screen_dialog',
      effectiveEngine: engine,
    }
  }
  return null
}

function makePiLikeRule(engine: 'pi' | 'vela'): EngineScreenRule {
  return {
    engine,
    startupGuarded: true,
    usesPiStillnessStartup: true,
    allowBorderlessCodexBox: false,
    composerEngine: 'pi',
    detectSignIn: isPiOrVelaSigningInOn,
    detectWorkingSignal: (prepared) => {
      if (isPiRetryingOn(prepared)) return 'retrying'
      if (isPiSpinnerOn(prepared)) return 'spinner'
      return null
    },
  }
}

/**
 * Exhaustive declarative screen-state rule table covering all 5 primary Vela
 * engines (`agy`, `claude`, `codex`, `pi`, `vela`) plus `grok`, `shell`, and `unknown`.
 */
export const ENGINE_SCREEN_RULES: Readonly<
  Record<ScreenEngine, EngineScreenRule>
> = {
  agy: {
    engine: 'agy',
    startupGuarded: true,
    usesPiStillnessStartup: false,
    allowBorderlessCodexBox: false,
    composerEngine: null,
    detectSignIn: isAgySigningInOn,
    detectWorkingSignal: () => null,
  },
  claude: {
    engine: 'claude',
    startupGuarded: true,
    usesPiStillnessStartup: false,
    allowBorderlessCodexBox: false,
    composerEngine: 'claude',
    detectSignIn: isClaudeSigningInOn,
    detectWorkingSignal: (prepared) =>
      prepared.nonEmptyOwn
        .slice(-10)
        .some((r) => CODEX_TURN_RUNS_RE.test(r.text))
        ? 'interrupt_hint'
        : null,
  },
  codex: {
    engine: 'codex',
    startupGuarded: true,
    usesPiStillnessStartup: false,
    allowBorderlessCodexBox: true,
    composerEngine: 'codex',
    detectSignIn: isCodexSigningInOn,
    detectWorkingSignal: (prepared) =>
      prepared.nonEmptyOwn
        .slice(-12)
        .some((r) => CODEX_TURN_RUNS_RE.test(r.text))
        ? 'interrupt_hint'
        : null,
  },
  pi: makePiLikeRule('pi'),
  vela: makePiLikeRule('vela'),
  grok: {
    engine: 'grok',
    startupGuarded: false,
    usesPiStillnessStartup: false,
    allowBorderlessCodexBox: false,
    composerEngine: 'grok',
    detectSignIn: () => false,
    detectWorkingSignal: () => null,
  },
  shell: {
    engine: 'shell',
    startupGuarded: false,
    usesPiStillnessStartup: false,
    allowBorderlessCodexBox: false,
    composerEngine: null,
    detectSignIn: () => false,
    detectWorkingSignal: () => null,
  },
  unknown: {
    engine: 'unknown',
    startupGuarded: false,
    usesPiStillnessStartup: false,
    allowBorderlessCodexBox: true,
    composerEngine: null,
    detectSignIn: (prepared) =>
      isClaudeSigningInOn(prepared) || isCodexSigningInOn(prepared),
    detectWorkingSignal: (prepared) =>
      isPiRetryingOn(prepared) ? 'retrying' : null,
  },
}
