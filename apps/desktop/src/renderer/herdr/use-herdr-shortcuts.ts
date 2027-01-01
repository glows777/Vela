/**
 * Global keyboard shortcuts scoped strictly to active Herdr GUI chats:
 * - `⇧⌘M` / `Ctrl+Shift+M`: open Model picker popover
 * - `⇧⌘T` / `Ctrl+Shift+T`: open Reasoning Effort popover
 * - `⇧⌘A` / `Ctrl+Shift+A`: open/focus Mode picker
 * - `⇧Tab` (focused, empty Herdr Composer): cycle live Mode
 * - `⇧⌘N` / `Ctrl+Shift+N`: open `NewAgentDialog` prefilled with terminal `cwd`, `machine`, `spaceId`
 */

import { type RefObject, useEffect, useRef } from 'react'
import {
  HERDR_SPACE_LABEL,
  type HerdrSnapshot,
  type HerdrTerminal,
} from '../../shared/herdr.ts'
import type { HerdrModelControlHandle } from '../conversation-chrome/model-picker.tsx'
import { hasUnmanagedOpenDialog, overlayStack } from '../ui/overlay-stack.ts'
import { buildHerdrSidebarModel } from './herdr-sidebar-model.ts'
import type { NewAgentPrefill } from './new-agent-dialog.tsx'

export type HerdrShortcutAction =
  | 'open-model'
  | 'open-effort'
  | 'open-mode'
  | 'cycle-mode'
  | 'new-agent'

export type HerdrShortcutEventLike = {
  key: string
  metaKey: boolean
  ctrlKey: boolean
  shiftKey: boolean
  altKey: boolean
  defaultPrevented: boolean
  isComposing: boolean
  repeat: boolean
}

export type HerdrShortcutMatchContext = {
  isMac: boolean
  hasOpenDialog: boolean
  inEmptyComposer: boolean
  slashMenuOpen: boolean
}

/** Pure shortcut classifier shared between `useHerdrShortcuts` and unit tests. */
export function matchHerdrShortcut(
  event: HerdrShortcutEventLike,
  ctx: HerdrShortcutMatchContext,
): HerdrShortcutAction | null {
  if (
    event.defaultPrevented ||
    event.isComposing ||
    event.key === 'Process' ||
    event.repeat ||
    ctx.hasOpenDialog
  ) {
    return null
  }

  if (
    event.key === 'Tab' &&
    event.shiftKey &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.altKey
  ) {
    return ctx.inEmptyComposer && !ctx.slashMenuOpen ? 'cycle-mode' : null
  }

  const primaryMod = ctx.isMac
    ? event.metaKey && !event.ctrlKey
    : event.ctrlKey && !event.metaKey
  if (!primaryMod || !event.shiftKey || event.altKey) return null

  switch (event.key.toLowerCase()) {
    case 'm':
      return 'open-model'
    case 't':
      return 'open-effort'
    case 'a':
      return 'open-mode'
    case 'n':
      return 'new-agent'
    default:
      return null
  }
}

function sanitizeSpaceLabel(terminal: HerdrTerminal): string | undefined {
  const raw = terminal.labels[HERDR_SPACE_LABEL]?.trim() ?? ''
  return raw && !raw.startsWith('folder:') ? raw : undefined
}

/** Builds a `NewAgentDialog` prefill matching the active terminal's location and space. */
export function buildNewAgentPrefillForTerminal(
  terminal: HerdrTerminal,
  snapshot?: HerdrSnapshot,
): NewAgentPrefill {
  const cwd = (terminal.foreground?.cwd || terminal.cwd).trim()
  let spaceId: string | undefined
  if (snapshot) {
    const sidebarModel = buildHerdrSidebarModel(snapshot)
    const machineGroup = sidebarModel.machines.find(
      (group) => group.machine === terminal.machine,
    )
    const matchedSpace = machineGroup?.spaces.find(
      (space) =>
        space.items.some(
          (item) => item.terminal.address === terminal.address,
        ) ||
        space.terminals.some(
          (item) => item.terminal.address === terminal.address,
        ),
    )
    if (matchedSpace) {
      spaceId = matchedSpace.realSpaceId
    } else if (
      !snapshot.terminals.some((item) => item.address === terminal.address)
    ) {
      spaceId = sanitizeSpaceLabel(terminal)
    }
  } else {
    spaceId = sanitizeSpaceLabel(terminal)
  }
  return {
    machine: terminal.machine,
    ...(cwd ? { cwd } : {}),
    ...(spaceId ? { spaceId } : {}),
  }
}

export function useHerdrShortcuts({
  enabled,
  isMac,
  terminal,
  snapshot,
  modelControlRef,
  onNewAgent,
}: {
  enabled: boolean
  isMac: boolean
  terminal: HerdrTerminal
  snapshot?: HerdrSnapshot
  modelControlRef: RefObject<HerdrModelControlHandle | null>
  onNewAgent?: (prefill?: NewAgentPrefill) => void
}) {
  const terminalRef = useRef(terminal)
  terminalRef.current = terminal
  const snapshotRef = useRef(snapshot)
  snapshotRef.current = snapshot
  const onNewAgentRef = useRef(onNewAgent)
  onNewAgentRef.current = onNewAgent

  useEffect(() => {
    if (!enabled) return
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target
      const draftKey = `herdr:${terminalRef.current.address}`
      const inEmptyComposer =
        target instanceof HTMLTextAreaElement &&
        target.dataset.draft === draftKey &&
        target.value === ''
      const slashMenuOpen =
        target instanceof Element &&
        Boolean(target.closest('[data-slash-open="true"]'))
      const hasOpenDialog = overlayStack.isBlocked() || hasUnmanagedOpenDialog()

      const action = matchHerdrShortcut(event, {
        isMac,
        hasOpenDialog,
        inEmptyComposer,
        slashMenuOpen,
      })
      if (!action) return

      if (action === 'open-model') {
        if (modelControlRef.current?.openModel()) event.preventDefault()
      } else if (action === 'open-effort') {
        if (modelControlRef.current?.openEffort()) event.preventDefault()
      } else if (action === 'open-mode') {
        if (modelControlRef.current?.openMode()) event.preventDefault()
      } else if (action === 'cycle-mode') {
        if (modelControlRef.current?.cycleMode()) event.preventDefault()
      } else if (action === 'new-agent' && onNewAgentRef.current) {
        event.preventDefault()
        onNewAgentRef.current(
          buildNewAgentPrefillForTerminal(
            terminalRef.current,
            snapshotRef.current,
          ),
        )
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [enabled, isMac, modelControlRef])
}
