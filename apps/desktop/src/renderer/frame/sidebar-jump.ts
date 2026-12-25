/**
 * Hold-`Cmd` (macOS) / Hold-`Ctrl` (Windows/Linux) `1-9` sidebar jump overlays
 * and ordered visible jump-target registry shared by `Sidebar`, `SidebarAgents`,
 * and `useAppShortcuts`.
 */

import { createContext, useContext, useEffect, useState } from 'react'

const CMD_HOLD_REVEAL_DELAY_MS = 250
export const MAX_SIDEBAR_JUMP_TARGETS = 9

export type SidebarJumpTarget = {
  key: string
  activate: () => void
}

type JumpRegistryState = {
  projects: readonly SidebarJumpTarget[]
  agents: readonly SidebarJumpTarget[]
}

const registry: JumpRegistryState = {
  projects: [],
  agents: [],
}

export function registerSidebarJumpTargets(
  section: keyof JumpRegistryState,
  targets: readonly SidebarJumpTarget[],
): void {
  registry[section] = targets
}

export function getVisibleSidebarJumpTargets(): SidebarJumpTarget[] {
  return [...registry.projects, ...registry.agents].slice(
    0,
    MAX_SIDEBAR_JUMP_TARGETS,
  )
}

export function invokeSidebarJumpTarget(index1Based: number): boolean {
  if (
    !Number.isInteger(index1Based) ||
    index1Based < 1 ||
    index1Based > MAX_SIDEBAR_JUMP_TARGETS
  ) {
    return false
  }
  const target = getVisibleSidebarJumpTargets()[index1Based - 1]
  if (!target) return false
  target.activate()
  return true
}

export function resetSidebarJumpRegistryForTest(): void {
  registry.projects = []
  registry.agents = []
}

/** Extracts a 1-9 digit from `KeyboardEvent` (`key` or `Digit1..Digit9` `code`). */
export function parseJumpDigitKey(event: {
  key: string
  code?: string
}): number | null {
  if (event.key >= '1' && event.key <= '9') {
    return Number(event.key)
  }
  if (event.code && /^Digit[1-9]$/.test(event.code)) {
    return Number(event.code.slice(5))
  }
  return null
}

export type SidebarJumpContextValue = {
  showBadges: boolean
  projectJumpCount: number
}

export const SidebarJumpContext = createContext<SidebarJumpContextValue>({
  showBadges: false,
  projectJumpCount: 0,
})

export function useSidebarJumpContext(): SidebarJumpContextValue {
  return useContext(SidebarJumpContext)
}

/**
 * Tracks a brief hold (`250ms`) of the standalone primary jump modifier (`Meta`
 * on macOS, `Control` on Windows/Linux) and reveals `1-9` sidebar jump badges
 * until release, blur, modal open, or another non-digit key press.
 */
export function useSidebarCmdHold({
  enabled,
  isMac,
  blocked,
  delayMs = CMD_HOLD_REVEAL_DELAY_MS,
}: {
  enabled: boolean
  isMac: boolean
  blocked: boolean
  delayMs?: number
}): boolean {
  const [visible, setVisible] = useState(false)

  useEffect(() => {
    if (!enabled || blocked || typeof window === 'undefined') {
      setVisible(false)
      return
    }
    const primaryKey = isMac ? 'Meta' : 'Control'
    let timer: ReturnType<typeof setTimeout> | null = null

    const clearTimer = () => {
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
    }
    const hide = () => {
      clearTimer()
      setVisible(false)
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.isComposing ||
        event.key === 'Process' ||
        event.keyCode === 229
      ) {
        hide()
        return
      }
      if (event.key === primaryKey) {
        const otherMod =
          event.altKey ||
          event.shiftKey ||
          (isMac ? event.ctrlKey : event.metaKey)
        if (otherMod) {
          hide()
          return
        }
        if (event.repeat || timer !== null) return
        timer = setTimeout(() => {
          timer = null
          setVisible(true)
        }, delayMs)
        return
      }
      // Keep badges visible if user presses a jump digit while holding the primary modifier.
      const primaryHeld = isMac ? event.metaKey : event.ctrlKey
      const otherMod =
        event.altKey ||
        event.shiftKey ||
        (isMac ? event.ctrlKey : event.metaKey)
      if (primaryHeld && !otherMod && parseJumpDigitKey(event) !== null) {
        return
      }
      hide()
    }

    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === primaryKey) hide()
    }

    const onVisibility = () => {
      if (document.visibilityState !== 'visible') hide()
    }

    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('keyup', onKeyUp, true)
    window.addEventListener('blur', hide)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      clearTimer()
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('keyup', onKeyUp, true)
      window.removeEventListener('blur', hide)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [enabled, isMac, blocked, delayMs])

  return visible
}
