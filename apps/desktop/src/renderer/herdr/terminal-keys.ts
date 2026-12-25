/**
 * Pure macOS keybinding, granular Left/Right Option-as-Meta, and IME-safe
 * custom key event handler for the embedded `@xterm/xterm` terminal surface.
 */

import type { TerminalOptionAsMeta } from '../../shared/terminal-profile.ts'

export const DOM_KEY_LOCATION_LEFT = 1
export const DOM_KEY_LOCATION_RIGHT = 2

export type TerminalKeyEventLike = {
  type: string
  key: string
  code?: string
  keyCode?: number
  location?: number
  metaKey: boolean
  ctrlKey: boolean
  altKey: boolean
  shiftKey: boolean
  isComposing?: boolean
  repeat?: boolean
  preventDefault: () => void
  stopPropagation: () => void
}

export type AltModifierState = {
  left: boolean
  right: boolean
}

export function createAltModifierState(): AltModifierState {
  return { left: false, right: false }
}

export function resetAltModifierState(state: AltModifierState): void {
  state.left = false
  state.right = false
}

/** Tracks left/right Option press state because non-modifier key events report `location === 0`. */
export function updateAltModifierState(
  state: AltModifierState,
  ev: Pick<
    TerminalKeyEventLike,
    'type' | 'key' | 'code' | 'location' | 'altKey'
  >,
): void {
  const isAltKey =
    ev.key === 'Alt' || ev.code === 'AltLeft' || ev.code === 'AltRight'
  if (isAltKey) {
    const isLeft =
      ev.location === DOM_KEY_LOCATION_LEFT || ev.code === 'AltLeft'
    const isRight =
      ev.location === DOM_KEY_LOCATION_RIGHT || ev.code === 'AltRight'
    if (ev.type === 'keydown') {
      if (isLeft) state.left = true
      else if (isRight) state.right = true
    } else if (ev.type === 'keyup') {
      if (isLeft) state.left = false
      else if (isRight) state.right = false
      else resetAltModifierState(state)
    }
    return
  }
  if (!ev.altKey) {
    resetAltModifierState(state)
  }
}

/** Determines whether the currently pressed Option key should act as Meta. */
export function isOptionAsMetaActive(
  optionAsMeta: TerminalOptionAsMeta,
  ev: Pick<
    TerminalKeyEventLike,
    'altKey' | 'ctrlKey' | 'metaKey' | 'location' | 'code'
  >,
  altState: Readonly<AltModifierState>,
): boolean {
  if (optionAsMeta === 'none') return false
  if (!ev.altKey || ev.ctrlKey || ev.metaKey) return false
  if (optionAsMeta === 'both') return true
  if (ev.location === DOM_KEY_LOCATION_LEFT || ev.code === 'AltLeft') {
    return optionAsMeta === 'left'
  }
  if (ev.location === DOM_KEY_LOCATION_RIGHT || ev.code === 'AltRight') {
    return optionAsMeta === 'right'
  }
  return optionAsMeta === 'left' ? altState.left : altState.right
}

const DIGIT_SHIFT_MAP = [')', '!', '@', '#', '$', '%', '^', '&', '*', '(']

const CODE_ASCII_MAP: Readonly<Record<string, readonly [string, string]>> = {
  Minus: ['-', '_'],
  Equal: ['=', '+'],
  BracketLeft: ['[', '{'],
  BracketRight: [']', '}'],
  Backslash: ['\\', '|'],
  Semicolon: [';', ':'],
  Quote: ["'", '"'],
  Backquote: ['`', '~'],
  Comma: [',', '<'],
  Period: ['.', '>'],
  Slash: ['/', '?'],
  Space: [' ', ' '],
}

const SHIFTED_ASCII_MAP: Readonly<Record<string, string>> = {
  '0': ')',
  '1': '!',
  '2': '@',
  '3': '#',
  '4': '$',
  '5': '%',
  '6': '^',
  '7': '&',
  '8': '*',
  '9': '(',
  '-': '_',
  '=': '+',
  '[': '{',
  ']': '}',
  '\\': '|',
  ';': ':',
  "'": '"',
  '`': '~',
  ',': '<',
  '.': '>',
  '/': '?',
}

function applyShiftToAsciiChar(ch: string, shiftKey: boolean): string {
  if (!shiftKey) return ch
  if (ch >= 'a' && ch <= 'z') return ch.toUpperCase()
  return SHIFTED_ASCII_MAP[ch] ?? ch
}

function resolveAsciiCharFromKeyEvent(
  ev: Pick<TerminalKeyEventLike, 'key' | 'code' | 'shiftKey'>,
  layoutMap?: ReadonlyMap<string, string> | null,
): string | null {
  const code = ev.code ?? ''
  if (code && layoutMap) {
    const mapped = layoutMap.get(code)
    if (mapped && mapped.length === 1) {
      const charCode = mapped.charCodeAt(0)
      if (charCode >= 0x20 && charCode <= 0x7e) {
        return applyShiftToAsciiChar(mapped, ev.shiftKey)
      }
    }
  }
  if (code.length === 4 && code.startsWith('Key')) {
    const letter = code[3]!
    if (letter >= 'A' && letter <= 'Z') {
      return ev.shiftKey ? letter : letter.toLowerCase()
    }
  }
  if (code.length === 6 && code.startsWith('Digit')) {
    const idx = code.charCodeAt(5) - 48
    if (idx >= 0 && idx <= 9) {
      return ev.shiftKey ? DIGIT_SHIFT_MAP[idx]! : String(idx)
    }
  }
  const punct = CODE_ASCII_MAP[code]
  if (punct) {
    return ev.shiftKey ? punct[1] : punct[0]
  }
  if (ev.key.length === 1) {
    const ch = ev.key.charCodeAt(0)
    if (ch >= 0x20 && ch <= 0x7e) {
      return ev.key
    }
  }
  return null
}

/**
 * Maps macOS Option combinations to terminal escape sequences.
 * Word navigation/deletion (`⌥←`, `⌥→`, `⌥⌫`, `⌥Delete`) works with either Option key on macOS,
 * while printable keys (`\x1b<char>`) and `⌥Enter` only emit Meta when `metaActive` is true so
 * the non-Meta Option key preserves native macOS symbol and dead-key composition.
 */
function mapOptionKeyToMetaSequence(
  ev: Pick<
    TerminalKeyEventLike,
    'key' | 'code' | 'altKey' | 'ctrlKey' | 'metaKey' | 'shiftKey'
  >,
  metaActive: boolean,
  isMac: boolean,
  layoutMap?: ReadonlyMap<string, string> | null,
): string | null {
  if (!isMac || !ev.altKey || ev.ctrlKey || ev.metaKey) return null

  if (!ev.shiftKey) {
    if (ev.key === 'ArrowLeft') return '\x1bb'
    if (ev.key === 'ArrowRight') return '\x1bf'
    if (ev.key === 'Backspace') return '\x1b\x7f'
    if (ev.key === 'Delete') return '\x1bd'
  }

  if (!metaActive) return null

  if (ev.key === 'Enter' && !ev.shiftKey) return '\x1b\r'

  const ascii = resolveAsciiCharFromKeyEvent(ev, layoutMap)
  if (ascii !== null) return `\x1b${ascii}`
  return null
}

/** Returns true when a key event is an IME composition event that xterm must handle natively. */
function isTerminalImeEvent(
  ev: Pick<TerminalKeyEventLike, 'isComposing' | 'key' | 'keyCode'>,
): boolean {
  return Boolean(ev.isComposing || ev.key === 'Process' || ev.keyCode === 229)
}

/** Classifies `⌘F`/`Ctrl+Shift+F` and macOS `⌘K` when focus sits on the terminal viewport wrapper. */
export function matchTerminalWrapperShortcut(
  ev: Pick<
    TerminalKeyEventLike,
    | 'key'
    | 'keyCode'
    | 'metaKey'
    | 'ctrlKey'
    | 'altKey'
    | 'shiftKey'
    | 'isComposing'
  >,
  isMac: boolean,
): 'find' | 'clear' | null {
  if (isTerminalImeEvent(ev) || ev.altKey) return null
  const key = ev.key.toLowerCase()
  if (isMac) {
    if (!ev.metaKey || ev.ctrlKey || ev.shiftKey) return null
    if (key === 'f') return 'find'
    if (key === 'k') return 'clear'
    return null
  }
  if (ev.ctrlKey && ev.shiftKey && !ev.metaKey && key === 'f') {
    return 'find'
  }
  return null
}

export type TerminalKeyHandlerDeps = {
  isMac: boolean
  getOptionAsMeta: () => TerminalOptionAsMeta
  getLayoutMap?: () => ReadonlyMap<string, string> | null
  altState: AltModifierState
  hasSelection: () => boolean
  getSelection: () => string
  copyText: (text: string) => void
  sendData: (data: string) => void
  clearTerminal: () => void
  openFind: () => void
}

/**
 * Builds an xterm `attachCustomKeyEventHandler` callback handling CJK IME safety,
 * macOS shortcuts (`⌘C`, `⌘V`, `⌘J`, `⌘K`, `⌘F`, `⌘←`, `⌘→`, `⌘⌫`), non-Mac `Ctrl+Shift+F`,
 * and granular Left/Right Option-as-Meta.
 */
export function createTerminalKeyHandler(
  deps: TerminalKeyHandlerDeps,
): (ev: TerminalKeyEventLike) => boolean {
  return (ev) => {
    updateAltModifierState(deps.altState, ev)

    if (isTerminalImeEvent(ev)) {
      return true
    }

    if (
      ev.key === 'Alt' ||
      ev.key === 'Meta' ||
      ev.key === 'Control' ||
      ev.key === 'Shift'
    ) {
      return true
    }

    const lowerKey = ev.key.toLowerCase()

    // Let global desktop landmark cycling (`F6` / `Shift+F6` / `Cmd+F6`) bubble cleanly.
    if (
      ev.key === 'F6' &&
      !ev.altKey &&
      !ev.ctrlKey &&
      (!ev.metaKey || deps.isMac)
    ) {
      return false
    }

    // Let global live theme preview (`Cmd+Opt+A` / `Ctrl+Alt+A`) bubble cleanly.
    if (
      ev.altKey &&
      !ev.shiftKey &&
      ev.metaKey === deps.isMac &&
      ev.ctrlKey !== deps.isMac &&
      (ev.code === 'KeyA' || lowerKey === 'a')
    ) {
      return false
    }

    if (deps.isMac && ev.metaKey && !ev.ctrlKey && !ev.altKey) {
      if (
        !ev.shiftKey &&
        ((ev.key >= '1' && ev.key <= '9') ||
          Boolean(ev.code && /^Digit[1-9]$/.test(ev.code)))
      ) {
        // Bubble cleanly to global sidebar `Cmd+1..9` jump shortcuts.
        return false
      }
      if (!ev.shiftKey && lowerKey === 'c') {
        if (ev.type === 'keydown' && deps.hasSelection()) {
          ev.preventDefault()
          deps.copyText(deps.getSelection())
        }
        return false
      }
      if (!ev.shiftKey && lowerKey === 'v') {
        // Let Electron/Chromium deliver the native paste event to xterm's textarea.
        return false
      }
      if (!ev.shiftKey && lowerKey === 'j') {
        // Bubble cleanly to HerdrChatView so ⌘J toggles Chat ↔ Terminal.
        return false
      }
      if (!ev.shiftKey && lowerKey === 'k') {
        // Clear terminal scrollback + viewport and block Vela's global ⌘K Command Palette.
        ev.preventDefault()
        ev.stopPropagation()
        if (ev.type === 'keydown' && !ev.repeat) {
          deps.clearTerminal()
        }
        return false
      }
      if (!ev.shiftKey && lowerKey === 'f') {
        ev.preventDefault()
        ev.stopPropagation()
        if (ev.type === 'keydown' && !ev.repeat) {
          deps.openFind()
        }
        return false
      }
      if (!ev.shiftKey && ev.key === 'ArrowLeft') {
        ev.preventDefault()
        ev.stopPropagation()
        if (ev.type === 'keydown') deps.sendData('\x01')
        return false
      }
      if (!ev.shiftKey && ev.key === 'ArrowRight') {
        ev.preventDefault()
        ev.stopPropagation()
        if (ev.type === 'keydown') deps.sendData('\x05')
        return false
      }
      if (!ev.shiftKey && ev.key === 'Backspace') {
        ev.preventDefault()
        ev.stopPropagation()
        if (ev.type === 'keydown') deps.sendData('\x15')
        return false
      }
    }

    if (
      !deps.isMac &&
      ev.ctrlKey &&
      ev.shiftKey &&
      !ev.metaKey &&
      !ev.altKey &&
      lowerKey === 'f'
    ) {
      ev.preventDefault()
      ev.stopPropagation()
      if (ev.type === 'keydown' && !ev.repeat) {
        deps.openFind()
      }
      return false
    }

    if (deps.isMac && ev.altKey && !ev.ctrlKey && !ev.metaKey) {
      const metaActive = isOptionAsMetaActive(
        deps.getOptionAsMeta(),
        ev,
        deps.altState,
      )
      const seq = mapOptionKeyToMetaSequence(
        ev,
        metaActive,
        deps.isMac,
        deps.getLayoutMap?.(),
      )
      if (seq !== null) {
        ev.preventDefault()
        ev.stopPropagation()
        if (ev.type === 'keydown') deps.sendData(seq)
        return false
      }
    }

    return true
  }
}
