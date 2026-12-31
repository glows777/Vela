/**
 * Unified cross-engine modal/dialog/choice rules and declarative 5-engine
 * screen rule table (`agy`, `claude`, `codex`, `pi`, `vela` + `grok`, `shell`,
 * `unknown`) operating directly on `PreparedScreen`.
 */

import {
  type ExtractedComposer,
  extractClaudeBox,
  extractCodexBox,
  extractGrokBox,
  extractPiBoxUnchecked,
  findCodexComposerOn,
  inputBoxBelow,
  inputBoxShowsLines,
  isInsideLiveInputBox,
  isRowInsidePiRuleBoxOn,
  type SubmitGuardEngine,
  underInputBox,
} from '../live-input-box.ts'
import {
  CONFIRM_SUFFIX_RE,
  MODAL_OVERLAY_RE,
  type NonEmptyRow,
  PAREN_RE,
  PICKER_CLOSE_HINT_RE,
  type PreparedScreen,
  QUESTION_HEADER_RE,
  SPACE_TOGGLE_RE,
  scanBareChoiceBlock,
} from './prepared.ts'
import type {
  BlockingDialogKind,
  DismissibleOverlayKind,
  ScreenEngine,
  TerminalScreenFacts,
  WorkingSignal,
} from './types.ts'

const PICKER_EDGE_RE = /^╰─.*╯$/
const PICKER_KEYS_RE = /^[│\s]*↑\/↓ models\b/
const PICKER_SET_DEFAULT_RE = /\bto\s+set\s+as\s+default\b/i
const PICKER_ACT_HINT_RE = /\bto\s+(?:select|cancel)\b/i
const EXPLICIT_MODEL_PICKER_RE =
  /\b(?:select\s+(?:a\s+)?(?:model|thinking|reasoning)|switch\s+model\?|search\s+models|filter\s+models)\b/i
const NUMBERED_OPTION_RE =
  /^\s*(?:[│|]\s*)?(?:[❯›>]\s*)?(\d+)\.\s+([^\r\n]*?)\s*(?:│[^\r\n]*)?$/
const NUMBERED_CHOICE_ROW_RE =
  /^\s*(?:[│|]\s*)?([❯›>→▶]\s*)?((?:\[[ xX✓✔]\]|[☐☑☒])\s*)?(\d{1,2})[.)]\s+((?:\[[ xX✓✔]\]|[☐☑☒])\s*)?\S/u
const YES_WORD_RE = /^(?:yes|allow|approve|proceed)\b/i
const NO_WORD_RE = /^(?:no|deny|reject|cancel)\b/i
const SHELL_EXTRA_CONFIRM_RE =
  /(?:\[nyae\]\??|\[yes\/no\]|\(yes\/no\))\s*[:?]?$/i
const PASSWORD_PROMPT_RE =
  /(?:^|\s)(?:password|passphrase|enter\s+pin|verification\s+code|\[sudo\])[^:\n]*:\s*$/i
const CONTINUATION_PROMPT_RE =
  /^(?:dquote|bquote|quote|heredoc|pipe|cmdsubst|subsh|cursh|for|while|if|then|else|elif|case|function|braceparam|math|select|repeat|array|cmdor|cmdand)?\s*>$/i
const CHOICE_MARK_RE = /^(?:[✓✔☒☑☐]|\[[ xX✓✔]\])\s+/
const EXTRA_CHOICE_HINT_RE = /\b(?:enter|return)\b\s*(?:to\s+)?accept\b/i
const FOLDER_TRUST_RE =
  /(?:do you trust (?:the )?(?:files|contents) (?:in|of) this (?:folder|directory|workspace|project)\b|trust this (?:folder|directory|workspace|project)\??|yes,\s*(?:i\s+)?trust this (?:folder|directory|workspace|project)\b|working with untrusted (?:contents|files)\b)/i
const CODEX_TURN_RUNS_RE = /\besc to interrupt\b/i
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

const isOverlayActive = (
  p: PreparedScreen,
  first: number,
  last = first,
  h = last,
  checkUnder = false,
) =>
  (!checkUnder || !underInputBox(p, h)) &&
  !inputBoxBelow(p, last) &&
  !isInsideLiveInputBox(p, first, last, h)

const isInComposer = (p: PreparedScreen, idx: number) =>
  isInsideLiveInputBox(p, idx, idx, -1) || isRowInsidePiRuleBoxOn(p, idx)

const matchesSignInTail = (p: PreparedScreen, re: RegExp, tail: number) =>
  p.nonEmptyOwn
    .slice(-tail)
    .some(
      (r) =>
        re.test(r.text) &&
        !inputBoxBelow(p, r.index) &&
        !isInComposer(p, r.index),
    )

const hasCorePickerCue = (rows: readonly NonEmptyRow[]): boolean =>
  rows.length > 0 &&
  (rows.slice(-3).some((r) => PICKER_CLOSE_HINT_RE.test(r.text)) ||
    rows
      .slice(-6)
      .some(
        (r) =>
          PICKER_SET_DEFAULT_RE.test(r.text) && PICKER_ACT_HINT_RE.test(r.text),
      ) ||
    (rows.length >= 2 &&
      PICKER_EDGE_RE.test(rows.at(-1)!.text.trim()) &&
      PICKER_KEYS_RE.test(rows.at(-2)!.text)))

function choiceHintRowOn(p: PreparedScreen): number {
  if (p.hintRowIndex >= 0) return p.hintRowIndex
  for (let i = p.framedOwnRows.length - 1, seen = 0; i >= 0 && seen < 6; i--) {
    const t = p.framedOwnRows[i]!
    if (!t) continue
    seen++
    const c = t.replace(PAREN_RE, '')
    if (SPACE_TOGGLE_RE.test(c) || EXTRA_CHOICE_HINT_RE.test(c)) return i
  }
  return -1
}

export const isScreenDialogOn = (p: PreparedScreen): boolean =>
  p.nonEmptyOwn.length > 0 &&
  (p.agySubagentRowIndex >= 0 ||
    (p.hintRowIndex >= 0 &&
      isOverlayActive(p, p.hintRowIndex, p.hintRowIndex, p.hintRowIndex, true)))

export const isPickerOpenOn = (p: PreparedScreen): boolean =>
  p.nonEmptyOwn.length > 0 &&
  (hasCorePickerCue(p.nonEmptyOwn) ||
    p.nonEmptyOwn
      .slice(-6)
      .some(
        (r) =>
          MODAL_OVERLAY_RE.test(r.text.replace(PAREN_RE, '')) &&
          !underInputBox(p, r.index) &&
          isOverlayActive(p, r.index, r.index, -1),
      ))

export const isPiDismissiblePickerOn = (
  p: PreparedScreen,
  pickerOpen: boolean,
  waits: boolean,
): boolean =>
  pickerOpen &&
  (!waits ||
    hasCorePickerCue(p.nonEmptyOwn) ||
    p.nonEmptyOwn
      .slice(-12)
      .some(
        (r) =>
          EXPLICIT_MODEL_PICKER_RE.test(r.text) && !inputBoxBelow(p, r.index),
      ))

function hasNumberedApprovalOn(p: PreparedScreen): boolean {
  const bottom = p.nonEmptyOwn.slice(-30)
  const yesIdx = bottom.findIndex((r) => {
    const m = NUMBERED_OPTION_RE.exec(r.text)
    return Boolean(m && m[1] === '1' && YES_WORD_RE.test(m[2]!))
  })
  if (yesIdx < 0) return false
  for (let i = yesIdx + 1; i < bottom.length; i++) {
    const m = NUMBERED_OPTION_RE.exec(bottom[i]!.text)
    if (m && NO_WORD_RE.test(m[2]!))
      return isOverlayActive(p, bottom[yesIdx]!.index, bottom[i]!.index)
  }
  return false
}

function hasConfirmPromptOn(p: PreparedScreen, shellExtra = false): boolean {
  const rows = p.nonEmptyOwn
  for (let i = rows.length - 1; i >= Math.max(0, rows.length - 4); i--) {
    const t = rows[i]!.text.trim()
    if (
      CONFIRM_SUFFIX_RE.test(t) ||
      (shellExtra && i === rows.length - 1 && SHELL_EXTRA_CONFIRM_RE.test(t))
    )
      return isOverlayActive(p, rows[i]!.index)
  }
  return false
}

function hasNumberedCursorMenuOn(p: PreparedScreen): boolean {
  const bottom = p.nonEmptyOwn.slice(-20)
  if (bottom.some((r) => CODEX_TURN_RUNS_RE.test(r.text))) return false
  let [first, last, nextNum] = [-1, -1, 1]
  let [sawCursor, sawBox, sawQ] = [false, false, false]
  for (let i = 0; i < bottom.length; i++) {
    if (QUESTION_HEADER_RE.test(p.framedOwnRows[bottom[i]!.index]!)) sawQ = true
    const m = NUMBERED_CHOICE_ROW_RE.exec(bottom[i]!.text)
    if (!m) continue
    const num = Number(m[3])
    if (num === 1) {
      first = last = i
      nextNum = 2
      sawCursor = Boolean(m[1])
      sawBox = Boolean(m[2] || m[4])
    } else if (first >= 0 && num === nextNum) {
      last = i
      nextNum++
      sawCursor ||= Boolean(m[1])
      sawBox ||= Boolean(m[2] || m[4])
    }
  }
  const h = choiceHintRowOn(p)
  return (
    first >= 0 &&
    nextNum >= 3 &&
    (sawCursor || sawBox) &&
    (sawBox || sawQ || h >= 0) &&
    bottom.length - 1 - last <= 4 &&
    isOverlayActive(
      p,
      bottom[first]!.index,
      bottom[last]!.index,
      h >= 0 ? h : bottom[last]!.index,
    )
  )
}

function hasUnnumberedChoiceOn(p: PreparedScreen): boolean {
  const h = choiceHintRowOn(p)
  if (h < 0 || !isOverlayActive(p, h, h, h, true)) return false
  const block = scanBareChoiceBlock(p.ownRows, p.framedOwnRows, h, {
    markRe: CHOICE_MARK_RE,
    allowIndentedCont: true,
  })
  return Boolean(
    block &&
      block.rows.length >= 2 &&
      isOverlayActive(p, block.cur, block.cur, h),
  )
}

export type EngineScreenRule = {
  readonly engine: ScreenEngine
  readonly startupGuarded: boolean
  readonly usesPiStillnessStartup: boolean
  readonly allowBorderlessCodexBox: boolean
  readonly composerEngine: SubmitGuardEngine | null
  readonly detectSignIn: (p: PreparedScreen) => boolean
  readonly detectWorkingSignal: (p: PreparedScreen) => WorkingSignal | null
}

export const isAgyInputBoxOn = (p: PreparedScreen) =>
  p.nonEmptyOwn.length > 0 &&
  inputBoxShowsLines(p, { allowBorderlessCodex: false })

export const isAgyModelGoBackOn = (p: PreparedScreen) =>
  p.nonEmptyOwn.some((r) => AGY_MODEL_GO_BACK_RE.test(r.text))

export function isClaudeSigningInOn(p: PreparedScreen): boolean {
  const rows = p.nonEmptyOwn
  for (let i = rows.length - 1, seen = 0; i >= 0 && seen < 10; i--) {
    seen++
    const { text, index } = rows[i]!
    if (seen === 1 && CLAUDE_PRESS_ENTER_RE.test(text)) return true
    if (CLAUDE_SIGNIN_MENU_RE.test(text) || CLAUDE_SIGNIN_CODE_RE.test(text))
      return !inputBoxBelow(p, index) && !isInComposer(p, index)
  }
  return false
}

export function isCodexSigningInOn(p: PreparedScreen): boolean {
  const bottom = p.nonEmptyOwn.slice(-24)
  if (
    bottom.length === 0 ||
    bottom.some((r) => CODEX_TURN_RUNS_RE.test(r.text)) ||
    findCodexComposerOn(p) !== null ||
    inputBoxShowsLines(p, { allowBorderlessCodex: false })
  )
    return false
  let welcomeIdx = -1
  let sawAuth = false
  for (const r of bottom) {
    if (isInComposer(p, r.index)) continue
    if (CODEX_SIGNIN_STRONG_RE.test(r.text)) return !inputBoxBelow(p, r.index)
    if (welcomeIdx < 0 && CODEX_WELCOME_RE.test(r.text)) welcomeIdx = r.index
    else if (welcomeIdx >= 0 && CODEX_AUTH_CHOICE_RE.test(r.text))
      sawAuth = true
  }
  return welcomeIdx >= 0 && sawAuth && !inputBoxBelow(p, welcomeIdx)
}

export function isCodexGoalPromptOn(p: PreparedScreen): boolean {
  const rows = p.ownRows
  for (let i = rows.length - 1; i >= 0; i--) {
    const leave = GOAL_PROMPT_LEAVE_RE.exec(rows[i]!)
    if (!leave) continue
    for (let j = i - 1; j >= Math.max(0, i - 4); j--) {
      const resume = GOAL_PROMPT_RESUME_RE.exec(rows[j]!)
      if (!resume) continue
      if (Boolean(resume[1]) === Boolean(leave[1])) return false
      return (
        rows
          .slice(Math.max(0, j - 16), j)
          .some((r) => GOAL_PROMPT_TITLE_RE.test(r)) &&
        !CODEX_TURN_RUNS_RE.test(rows.slice(i).join('\n'))
      )
    }
    return false
  }
  return false
}

export const hasCodexFootPromptRowOn = (p: PreparedScreen) =>
  p.nonEmptyOwn.slice(-12).some((r) => CODEX_INPUT_ROW_RE.test(r.text))

export function isCodexHeldElsewhereOn(p: PreparedScreen): boolean {
  const foot = p.nonEmptyOwn.slice(-12)
  for (let i = foot.length - 1; i >= 0; i--) {
    const t = foot[i]!.text
    if (CODEX_INPUT_ROW_RE.test(t)) return false
    if (
      t.includes('🔒') ||
      HELD_BANNER_LEAD_RE.test(t) ||
      /\br\s+to\s+retry\b/i.test(t)
    ) {
      const flat = foot
        .slice(i)
        .map((r) => r.text)
        .join(' ')
        .replace(/\s+/g, ' ')
      if (HELD_NOTE_RE.test(flat) || HELD_RETRY_FORK_QUIT_RE.test(flat))
        return true
    }
  }
  return false
}

export const isPiRetryingOn = (p: PreparedScreen) =>
  p.nonEmptyOwn.some((r) => PI_RETRYING_RE.test(r.text))
export const isPiSpinnerOn = (p: PreparedScreen) =>
  p.nonEmptyOwn.some((r) => PI_SPINNER_ROW_RE.test(r.text))

export const waitsOnPersonOn = (
  p: PreparedScreen,
  engine: ScreenEngine = 'unknown',
): boolean =>
  p.nonEmptyOwn.length > 0 &&
  (p.agySubagentRowIndex >= 0 ||
    hasNumberedApprovalOn(p) ||
    hasNumberedCursorMenuOn(p) ||
    hasConfirmPromptOn(p) ||
    hasUnnumberedChoiceOn(p) ||
    ENGINE_SCREEN_RULES[engine].detectSignIn(p))

export function isClaudeLimitMenuOn(p: PreparedScreen): boolean {
  const lines = p.ownRows
  let limitRow = -1
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 30); i--) {
    if (LIMIT_MENU_ROW_RE.test(lines[i]!)) {
      limitRow = i
      break
    }
  }
  if (limitRow < 0 || inputBoxBelow(p, limitRow) || inputBoxShowsLines(p))
    return false
  return (
    waitsOnPersonOn(p) ||
    lines
      .slice(limitRow + 1, limitRow + 8)
      .some((l) => NEXT_NUMBERED_ROW_RE.test(l))
  )
}

export function extractComposerForPrepared(
  p: PreparedScreen,
  engine: ScreenEngine,
  blockedOrModal: boolean,
): ExtractedComposer | null {
  const { cleanRows, rawRows } = p
  if (engine === 'claude') return extractClaudeBox(cleanRows, rawRows)
  if (engine === 'codex') return extractCodexBox(p)
  if (engine === 'grok') return extractGrokBox(cleanRows, rawRows)
  if (engine === 'pi' || engine === 'vela')
    return blockedOrModal ? null : extractPiBoxUnchecked(cleanRows, rawRows)
  if (engine === 'agy' || engine === 'shell') return null
  return (
    extractClaudeBox(cleanRows, rawRows) ??
    extractCodexBox(p) ??
    extractGrokBox(cleanRows, rawRows) ??
    (blockedOrModal ? null : extractPiBoxUnchecked(cleanRows, rawRows))
  )
}

type BaseFacts = Omit<
  TerminalScreenFacts,
  'blockingDialogKind' | 'blockingReason'
>

export function detectDismissibleOverlayOn(
  p: PreparedScreen,
  engine: ScreenEngine,
  f: BaseFacts,
): {
  readonly overlayKind: DismissibleOverlayKind
  readonly dismissKey: 'esc' | 'r'
  readonly reason: string
  readonly effectiveEngine: ScreenEngine
} | null {
  const hit = (
    overlayKind: DismissibleOverlayKind,
    dismissKey: 'esc' | 'r',
    fb: ScreenEngine,
  ) => ({
    overlayKind,
    dismissKey,
    reason: overlayKind,
    effectiveEngine: engine === 'unknown' ? fb : engine,
  })
  if (f.claudeLimitMenuOpen && (engine === 'claude' || engine === 'unknown'))
    return hit('claude_limit_menu', 'esc', 'claude')
  if (f.codexHeldElsewhere && (engine === 'codex' || engine === 'unknown'))
    return hit('codex_open_elsewhere', 'r', 'codex')
  if (f.codexGoalPromptOpen && (engine === 'codex' || engine === 'unknown'))
    return hit('codex_goal_prompt', 'esc', 'codex')
  if (f.agyModelGoBack && (engine === 'agy' || engine === 'unknown'))
    return hit('agy_model_picker', 'esc', 'agy')
  return f.piDismissiblePickerOpen &&
    p.nonEmptyOwn.length > 0 &&
    (engine === 'pi' || engine === 'vela')
    ? hit('pi_picker', 'esc', engine)
    : null
}

export function detectBlockingDialogOn(
  p: PreparedScreen,
  engine: ScreenEngine,
  f: BaseFacts,
): {
  readonly dialogKind: BlockingDialogKind
  readonly reason: string
  readonly effectiveEngine: ScreenEngine
} | null {
  if (p.nonEmptyOwn.length === 0) return null
  const hit = (
    dialogKind: BlockingDialogKind,
    reason: string,
    effectiveEngine: ScreenEngine = engine,
  ) => ({ dialogKind, reason, effectiveEngine })
  const trustOr = (kind: BlockingDialogKind, reason: string) =>
    p.nonEmptyOwn.slice(-12).some((r) => FOLDER_TRUST_RE.test(r.text))
      ? hit('folder_trust', 'folder_trust')
      : hit(kind, reason)

  if (f.claudeSigningIn && (engine === 'claude' || engine === 'unknown'))
    return hit(
      'sign_in',
      'claude_sign_in',
      engine === 'unknown' ? 'claude' : engine,
    )
  if (f.codexSigningIn && (engine === 'codex' || engine === 'unknown'))
    return hit(
      'sign_in',
      'codex_sign_in',
      engine === 'unknown' ? 'codex' : engine,
    )
  if (
    engine !== 'claude' &&
    engine !== 'codex' &&
    ENGINE_SCREEN_RULES[engine].detectSignIn(p)
  )
    return hit('sign_in', `${engine}_sign_in`)
  if (p.agySubagentRowIndex >= 0)
    return hit(
      'approval',
      'agy_subagent_approval',
      engine === 'unknown' ? 'agy' : engine,
    )
  if (hasNumberedApprovalOn(p)) return trustOr('approval', 'numbered_approval')
  if (hasNumberedCursorMenuOn(p))
    return trustOr('question', 'numbered_choice_menu')
  if (hasConfirmPromptOn(p, true))
    return trustOr('confirmation', 'confirmation_prompt')
  const last = p.nonEmptyOwn.at(-1)
  if (
    last &&
    PASSWORD_PROMPT_RE.test(last.text.trim()) &&
    isOverlayActive(p, last.index)
  )
    return hit('credential', 'credential_prompt')
  if (hasUnnumberedChoiceOn(p)) return trustOr('question', 'unnumbered_choice')
  if (
    engine === 'shell' &&
    last &&
    CONTINUATION_PROMPT_RE.test(last.text.trim())
  )
    return hit('continuation', 'continuation_prompt', 'shell')
  if (f.pickerOpen) return hit('picker', 'picker_open')
  return f.screenDialog ? trustOr('generic_dialog', 'screen_dialog') : null
}

const interruptWork =
  (tail: number) =>
  (p: PreparedScreen): WorkingSignal | null =>
    p.nonEmptyOwn.slice(-tail).some((r) => CODEX_TURN_RUNS_RE.test(r.text))
      ? 'interrupt_hint'
      : null

const rule = (
  engine: ScreenEngine,
  o: Partial<EngineScreenRule> = {},
): EngineScreenRule => ({
  engine,
  startupGuarded: false,
  usesPiStillnessStartup: false,
  allowBorderlessCodexBox: false,
  composerEngine: null,
  detectSignIn: () => false,
  detectWorkingSignal: () => null,
  ...o,
})

const piRule: Partial<EngineScreenRule> = {
  startupGuarded: true,
  usesPiStillnessStartup: true,
  composerEngine: 'pi',
  detectSignIn: (p) =>
    p.nonEmptyOwn.length > 0 &&
    extractPiBoxUnchecked(p.cleanRows, p.rawRows) === null &&
    matchesSignInTail(p, PI_VELA_SIGNIN_RE, 16),
  detectWorkingSignal: (p) =>
    isPiRetryingOn(p) ? 'retrying' : isPiSpinnerOn(p) ? 'spinner' : null,
}

export const ENGINE_SCREEN_RULES: Readonly<
  Record<ScreenEngine, EngineScreenRule>
> = {
  agy: rule('agy', {
    startupGuarded: true,
    detectSignIn: (p) =>
      p.nonEmptyOwn.length > 0 &&
      !isAgyInputBoxOn(p) &&
      matchesSignInTail(p, AGY_SIGNIN_RE, 20),
  }),
  claude: rule('claude', {
    startupGuarded: true,
    composerEngine: 'claude',
    detectSignIn: isClaudeSigningInOn,
    detectWorkingSignal: interruptWork(10),
  }),
  codex: rule('codex', {
    startupGuarded: true,
    allowBorderlessCodexBox: true,
    composerEngine: 'codex',
    detectSignIn: isCodexSigningInOn,
    detectWorkingSignal: interruptWork(12),
  }),
  pi: rule('pi', piRule),
  vela: rule('vela', piRule),
  grok: rule('grok', { composerEngine: 'grok' }),
  shell: rule('shell'),
  unknown: rule('unknown', {
    allowBorderlessCodexBox: true,
    detectSignIn: (p) => isClaudeSigningInOn(p) || isCodexSigningInOn(p),
    detectWorkingSignal: (p) => (isPiRetryingOn(p) ? 'retrying' : null),
  }),
}
