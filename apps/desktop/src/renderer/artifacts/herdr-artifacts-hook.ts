/**
 * Thin Herdr-specific adapter around `useSessionArtifacts` keeping `herdr-chat-view.tsx`
 * compact and below its 760-line ceiling.
 */

import {
  type Dispatch,
  type RefObject,
  type SetStateAction,
  useCallback,
  useEffect,
  useMemo,
  useRef,
} from 'react'
import type { ComposerAttachment, Message } from '../../shared/bridge.ts'
import {
  type HerdrTerminal,
  type HerdrTranscriptBinding,
  terminalMachineOf,
} from '../../shared/herdr.ts'
import {
  formatHerdrOpenArtifactsSession,
  formatVelaOpenArtifactsSession,
  mapHerdrEngineToOpenArtifactsHarness,
  type OpenArtifactsNativeBinding,
} from '../../shared/open-artifacts.ts'
import { isBridgeTerminalAddress } from '../../shared/remote-hosts.ts'
import { composerDraft } from '../components/composer-drafts.ts'
import type { HerdrDrawerController } from '../herdr/herdr-drawer-controller.ts'
import type { HerdrDrawerTab } from '../herdr/view-helpers.ts'
import type {
  ArtifactFeedbackOutcome,
  SessionArtifactsContextValue,
} from './artifact-context.tsx'
import {
  prependActiveOpenArtifactContext,
  readActiveOpenArtifactContextPrefix,
} from './open-artifacts-store.ts'
import {
  type SessionArtifactsState,
  useSessionArtifacts,
} from './use-session-artifacts.ts'

export function isRemoteHerdrAddress(address: string): boolean {
  return isBridgeTerminalAddress(address) || terminalMachineOf(address) !== null
}

/** Resolves a local Herdr terminal's bound transcript into its native Open Artifacts harness identity. */
export function resolveHerdrNativeOpenArtifactsBinding(
  binding: HerdrTranscriptBinding | undefined,
  fallbackEngine?: string | null,
): OpenArtifactsNativeBinding | undefined {
  if (!binding || binding.kind === 'unbound') return undefined
  if (binding.kind === 'file') {
    const harness = mapHerdrEngineToOpenArtifactsHarness(binding.engine)
    if (!harness || !binding.sessionId.trim()) return undefined
    return { harness, sessionId: binding.sessionId.trim() }
  }
  if (binding.kind === 'vela-rpc') {
    const trimmed = binding.sessionId.trim()
    if (!trimmed) return undefined
    return {
      harness: 'vela',
      sessionId: formatVelaOpenArtifactsSession(trimmed),
    }
  }
  const pendingId = binding.sessionId?.trim()
  if (!pendingId) return undefined
  const harness = mapHerdrEngineToOpenArtifactsHarness(
    binding.engine || fallbackEngine,
  )
  if (!harness) return undefined
  return {
    harness,
    sessionId:
      harness === 'vela'
        ? formatVelaOpenArtifactsSession(pendingId)
        : pendingId,
  }
}

/** Reads active Open Artifact selection context prefix for a Herdr user turn without mutating display text. */
export function readHerdrOpenArtifactContextPrefix(
  address: string,
  cwd: string | undefined,
): Promise<string | undefined> {
  if (isRemoteHerdrAddress(address)) return Promise.resolve(undefined)
  return readActiveOpenArtifactContextPrefix(`herdr:${address}`, {
    session: formatHerdrOpenArtifactsSession(address),
    ...(cwd ? { workspace: cwd } : {}),
  })
}

/** Prepends active Open Artifact selection context to a Herdr user turn message when open. */
export function prependHerdrOpenArtifactContext(
  address: string,
  cwd: string | undefined,
  text: string,
): Promise<string> {
  if (isRemoteHerdrAddress(address)) return Promise.resolve(text)
  return prependActiveOpenArtifactContext(`herdr:${address}`, text, {
    session: formatHerdrOpenArtifactsSession(address),
    ...(cwd ? { workspace: cwd } : {}),
  })
}

/**
 * Resolves drawer & `<main>` visibility for `HerdrChatView` when internal drawers are disabled
 * (`disableDrawer`) or artifacts are delegated to an external Project modal/split stage.
 */
export function resolveHerdrArtifactDrawerVisibility(opts: {
  disableDrawer?: boolean
  hasExternalArtifactHandler: boolean
  externalArtifactPanelOpen?: boolean
  effectiveDrawer: HerdrDrawerTab | null
  isMaximized: boolean
}): {
  topbarEffectiveDrawer: HerdrDrawerTab | null
  suppressInternalDrawer: boolean
  hideMainStage: boolean
  shouldCloseStaleArtifactsDrawer: boolean
} {
  const shouldCloseStaleArtifactsDrawer =
    opts.hasExternalArtifactHandler && opts.effectiveDrawer === 'artifacts'
  const topbarEffectiveDrawer: HerdrDrawerTab | null =
    opts.hasExternalArtifactHandler
      ? opts.externalArtifactPanelOpen
        ? 'artifacts'
        : opts.effectiveDrawer === 'artifacts'
          ? null
          : opts.effectiveDrawer
      : opts.effectiveDrawer
  const suppressInternalDrawer = Boolean(
    opts.disableDrawer || shouldCloseStaleArtifactsDrawer,
  )
  const hideMainStage = !suppressInternalDrawer && opts.isMaximized
  return {
    topbarEffectiveDrawer,
    suppressInternalDrawer,
    hideMainStage,
    shouldCloseStaleArtifactsDrawer,
  }
}

export function useHerdrSessionArtifacts({
  terminal,
  cwd,
  title,
  running,
  binding,
  engine,
  messages,
  isLive,
  isGuiChat,
  drawerCtrl,
  activeAddressRef,
  handleSend,
  setComposerFocusSignal,
  onOpenArtifactExternal,
  onCloseArtifactExternal,
  externalArtifactPanelOpen,
  onSessionArtifactsChange,
  disableDrawer = false,
}: {
  terminal: Pick<HerdrTerminal, 'address' | 'machine'>
  cwd: string
  title?: string
  running?: boolean
  binding?: HerdrTranscriptBinding
  engine?: string | null
  messages: readonly Message[]
  isLive: boolean
  isGuiChat: boolean
  drawerCtrl: Pick<
    HerdrDrawerController,
    | 'effectiveDrawer'
    | 'isMaximized'
    | 'openDrawer'
    | 'closeDrawer'
    | 'toggleDrawer'
    | 'setViewMode'
  >
  activeAddressRef: RefObject<string>
  handleSend: (
    text: string,
    attachments: ComposerAttachment[] | undefined,
    isCurrent: () => boolean,
  ) => Promise<boolean>
  setComposerFocusSignal: Dispatch<SetStateAction<number>>
  onOpenArtifactExternal?: (artifactId: string) => void
  onCloseArtifactExternal?: () => void
  externalArtifactPanelOpen?: boolean
  onSessionArtifactsChange?: (ctx: SessionArtifactsContextValue | null) => void
  disableDrawer?: boolean
}): SessionArtifactsState & {
  topbarEffectiveDrawer: HerdrDrawerTab | null
  handleToggleTopbarDrawer: (tab: HerdrDrawerTab) => void
  suppressInternalDrawer: boolean
  hideMainStage: boolean
} {
  const { address, machine } = terminal
  const workspaceTarget = useMemo(
    () => ({ kind: 'herdr' as const, address }),
    [address],
  )
  const onOpenArtifactExternalRef = useRef(onOpenArtifactExternal)
  onOpenArtifactExternalRef.current = onOpenArtifactExternal
  const onCloseArtifactExternalRef = useRef(onCloseArtifactExternal)
  onCloseArtifactExternalRef.current = onCloseArtifactExternal

  const openArtifactsDrawer = useCallback(
    (artifactId?: string) => {
      if (onOpenArtifactExternalRef.current) {
        onOpenArtifactExternalRef.current(artifactId ?? '')
        return
      }
      drawerCtrl.openDrawer('artifacts')
    },
    [drawerCtrl.openDrawer],
  )
  const closeArtifactsDrawer = useCallback(() => {
    if (onCloseArtifactExternalRef.current) {
      onCloseArtifactExternalRef.current()
      return
    }
    drawerCtrl.closeDrawer()
  }, [drawerCtrl.closeDrawer])

  const handleFeedback = useCallback(
    async (
      text: string,
      mode: 'send' | 'draft' = 'send',
    ): Promise<ArtifactFeedbackOutcome> => {
      if (mode === 'send' && isLive && isGuiChat) {
        drawerCtrl.setViewMode('chat')
        const sent = await handleSend(
          text,
          undefined,
          () => activeAddressRef.current === address,
        )
        if (sent) return 'sent'
      }
      const draft = composerDraft(`herdr:${address}`)
      const existing = draft.text
      draft.write(existing ? `${existing}\n\n${text}` : text)
      if (activeAddressRef.current === address) {
        drawerCtrl.setViewMode('chat')
        setComposerFocusSignal((n) => n + 1)
      }
      return 'drafted'
    },
    [
      address,
      isLive,
      isGuiChat,
      drawerCtrl.setViewMode,
      handleSend,
      activeAddressRef,
      setComposerFocusSignal,
    ],
  )

  const isRemote =
    (machine !== undefined && machine !== null) || isRemoteHerdrAddress(address)
  const resolvedBinding = isRemote
    ? undefined
    : resolveHerdrNativeOpenArtifactsBinding(binding, engine)
  const bindingHarness = resolvedBinding?.harness
  const bindingSessionId = resolvedBinding?.sessionId
  const nativeBinding = useMemo<OpenArtifactsNativeBinding | undefined>(
    () =>
      bindingHarness && bindingSessionId
        ? { harness: bindingHarness, sessionId: bindingSessionId }
        : undefined,
    [bindingHarness, bindingSessionId],
  )

  const state = useSessionArtifacts({
    scope: `herdr:${address}`,
    messages,
    workspaceTarget,
    workspaceCwd: cwd,
    isLocalWorkspace: !isRemote,
    openArtifactsSessionKey: isRemote
      ? undefined
      : formatHerdrOpenArtifactsSession(address),
    openArtifactsNativeBinding: nativeBinding,
    openArtifactsTitle: title,
    openArtifactsRunning: running,
    attachOpenArtifacts: isLive,
    panelOpen: onOpenArtifactExternal
      ? Boolean(externalArtifactPanelOpen)
      : drawerCtrl.effectiveDrawer === 'artifacts',
    onOpenPanel: openArtifactsDrawer,
    onClosePanel: closeArtifactsDrawer,
    onSendFeedback: handleFeedback,
  })

  const onSessionArtifactsChangeRef = useRef(onSessionArtifactsChange)
  onSessionArtifactsChangeRef.current = onSessionArtifactsChange
  useEffect(() => {
    onSessionArtifactsChangeRef.current?.(state.contextValue)
  }, [state.contextValue])
  useEffect(
    () => () => {
      onSessionArtifactsChangeRef.current?.(null)
    },
    [],
  )

  const handleToggleTopbarDrawer = useCallback(
    (tab: HerdrDrawerTab) => {
      if (tab === 'artifacts' && onOpenArtifactExternalRef.current) {
        if (externalArtifactPanelOpen && onCloseArtifactExternalRef.current) {
          onCloseArtifactExternalRef.current()
        } else {
          onOpenArtifactExternalRef.current(
            state.activeArtifactId ?? state.artifacts.at(-1)?.id ?? '',
          )
        }
        return
      }
      drawerCtrl.toggleDrawer(tab)
    },
    [
      externalArtifactPanelOpen,
      state.activeArtifactId,
      state.artifacts,
      drawerCtrl.toggleDrawer,
    ],
  )

  const {
    topbarEffectiveDrawer,
    suppressInternalDrawer,
    hideMainStage,
    shouldCloseStaleArtifactsDrawer,
  } = resolveHerdrArtifactDrawerVisibility({
    disableDrawer,
    hasExternalArtifactHandler: Boolean(onOpenArtifactExternal),
    externalArtifactPanelOpen,
    effectiveDrawer: drawerCtrl.effectiveDrawer,
    isMaximized: drawerCtrl.isMaximized,
  })

  useEffect(() => {
    if (shouldCloseStaleArtifactsDrawer) {
      drawerCtrl.closeDrawer()
    }
  }, [shouldCloseStaleArtifactsDrawer, drawerCtrl.closeDrawer])

  return {
    ...state,
    topbarEffectiveDrawer,
    handleToggleTopbarDrawer,
    suppressInternalDrawer,
    hideMainStage,
  }
}
