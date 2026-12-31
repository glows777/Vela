/**
 * Route view for an active Herdr agent route (`view.name === 'agent'`):
 * renders `<HerdrLaunchingView />` while a newly requested launch is opening or
 * failed, `<HerdrChatView />` once the live terminal exists, or a loading shell
 * while the initial Herdr snapshot is still connecting.
 */

import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import type { HerdrSnapshot, HerdrTerminal } from '../../shared/herdr.ts'
import { CHAT_MISS_GRACE_MS } from '../../shared/herdr-ops.ts'
import {
  listHerdrDraftAddresses,
  subscribeComposerDraftPresence,
} from '../components/composer-drafts.ts'
import { useI18n } from '../i18n.tsx'
import {
  evictInspectorScope,
  herdrScopeKey,
  pruneHerdrInspectorScopes,
} from '../inspector/inspector-state-store.ts'
import { HerdrChatView } from './herdr-chat-view.tsx'
import {
  deriveHerdrStartupState,
  HerdrLaunchingView,
} from './herdr-startup-card.tsx'
import { getHerdrBridge } from './herdr-store.ts'
import type { NewAgentPrefill } from './new-agent-dialog.tsx'
import type { ActiveHerdrStartup, useHerdrLaunch } from './use-herdr-launch.ts'

export function pendingHerdrLaunchForAddress(
  startup: ActiveHerdrStartup | null,
  address: string,
): ActiveHerdrStartup | null {
  return startup &&
    (startup.phase === 'opening' || startup.phase === 'failed') &&
    startup.viewAddress === address
    ? startup
    : null
}

/**
 * Retains the last observed `HerdrTerminal` for an active agent route for up to
 * `10s` (`CHAT_MISS_GRACE_MS`) across transient `herdr-core` reconnects so the
 * chat stage never blanks or navigates away on brief socket drops.
 */
export function useHerdrActiveAgentGrace(
  address: string | null,
  terminals: readonly HerdrTerminal[] | undefined,
  launchedAgent: HerdrTerminal | null | undefined,
  graceMs = CHAT_MISS_GRACE_MS,
): {
  terminal: HerdrTerminal | undefined
  markRemoved: (removedAddress: string) => void
} {
  const liveTerminal = address
    ? (terminals?.find((t) => t.address === address) ??
      (launchedAgent?.address === address ? launchedAgent : undefined))
    : undefined
  const lastLiveRef = useRef<HerdrTerminal | undefined>(undefined)
  const removedTerminalRef = useRef<{
    address: string
    terminal: HerdrTerminal | undefined
  } | null>(null)
  const [expiredAddress, setExpiredAddress] = useState<string | null>(null)

  useEffect(() => {
    if (liveTerminal && liveTerminal.address === address) {
      const removed = removedTerminalRef.current
      if (
        removed &&
        removed.address === address &&
        removed.terminal === liveTerminal
      ) {
        lastLiveRef.current = undefined
        return
      }
      removedTerminalRef.current = null
      lastLiveRef.current = liveTerminal
      if (expiredAddress !== null) setExpiredAddress(null)
      return
    }

    if (!address) {
      lastLiveRef.current = undefined
      removedTerminalRef.current = null
      if (expiredAddress !== null) setExpiredAddress(null)
      return
    }

    if (lastLiveRef.current?.address !== address) {
      lastLiveRef.current = undefined
      if (expiredAddress !== null) setExpiredAddress(null)
      return
    }

    if (removedTerminalRef.current?.address === address) {
      lastLiveRef.current = undefined
      if (expiredAddress !== address) setExpiredAddress(address)
      return
    }

    if (expiredAddress === address) return

    const timer = setTimeout(() => {
      if (lastLiveRef.current?.address === address) {
        lastLiveRef.current = undefined
        setExpiredAddress(address)
      }
    }, graceMs)
    return () => clearTimeout(timer)
  }, [address, liveTerminal, graceMs, expiredAddress])

  const markRemoved = useCallback((removedAddress: string) => {
    const held =
      lastLiveRef.current?.address === removedAddress
        ? lastLiveRef.current
        : undefined
    removedTerminalRef.current = { address: removedAddress, terminal: held }
    if (held) lastLiveRef.current = undefined
    setExpiredAddress(removedAddress)
  }, [])

  const held =
    !liveTerminal &&
    address &&
    expiredAddress !== address &&
    removedTerminalRef.current?.address !== address &&
    lastLiveRef.current?.address === address
      ? lastLiveRef.current
      : undefined
  return { terminal: liveTerminal ?? held, markRemoved }
}

/**
 * Mirrors unsent GUI Composer drafts (`herdr:<address>`) to main-process
 * `HerdrRuntime` so background tabs with drafts are never auto-slept or PTY-reclaimed.
 */
export function useHerdrDraftPresenceSync(): void {
  useEffect(() => {
    const bridge = getHerdrBridge()
    if (!bridge?.setDraftTerminals) return
    let lastKey = ''
    const sync = () => {
      const next = listHerdrDraftAddresses()
      const key = next.join('\0')
      if (key === lastKey) return
      lastKey = key
      void bridge.setDraftTerminals?.(next).catch(() => {})
    }
    sync()
    return subscribeComposerDraftPresence(sync)
  }, [])
}

type HerdrRouteViewProps = {
  pendingLaunch: ActiveHerdrStartup | null
  activeAgent: HerdrTerminal | undefined
  herdrSnapshot: HerdrSnapshot
  herdrReady: boolean
  herdrLaunch: ReturnType<typeof useHerdrLaunch>
  sidebarCollapsed: boolean
  isMac: boolean
  fallbackClassName: string
  headerBar: ReactNode
  onSelectTerminal: (address: string) => void
  onResumeTerminal?: (
    terminal: HerdrTerminal,
    reused: boolean,
    options?: { notice?: string; autoFocusComposer?: boolean },
  ) => void
  onToggleSidebar: () => void
  onNewAgent?: (prefill?: NewAgentPrefill) => void
  onAgentRemoved?: () => void
}

export function HerdrRouteView({
  pendingLaunch,
  activeAgent,
  herdrSnapshot,
  herdrReady,
  herdrLaunch,
  sidebarCollapsed,
  isMac,
  fallbackClassName,
  headerBar,
  onSelectTerminal,
  onResumeTerminal,
  onToggleSidebar,
  onNewAgent,
  onAgentRemoved,
}: HerdrRouteViewProps) {
  const { t } = useI18n()
  const activeAddress = activeAgent?.address
  const launchedAddress = herdrLaunch.launchedAgent?.address

  useEffect(() => {
    if (!herdrReady) return
    pruneHerdrInspectorScopes(herdrSnapshot, [activeAddress, launchedAddress])
  }, [herdrReady, herdrSnapshot, activeAddress, launchedAddress])

  const handleAgentRemoved = useCallback(() => {
    if (activeAddress) evictInspectorScope(herdrScopeKey(activeAddress))
    onAgentRemoved?.()
  }, [activeAddress, onAgentRemoved])

  if (pendingLaunch) {
    return (
      <HerdrLaunchingView
        title={pendingLaunch.request.title}
        cwd={pendingLaunch.request.cwd}
        machine={pendingLaunch.request.machine}
        firstMessage={pendingLaunch.request.firstMessage}
        state={
          deriveHerdrStartupState({
            phase: pendingLaunch.phase === 'failed' ? 'failed' : 'opening',
            engineLabel: pendingLaunch.request.engineLabel,
            hasFirstMessage: Boolean(
              pendingLaunch.request.firstMessage?.trim(),
            ),
            terminal: null,
            bindingKind: null,
            transcriptMessages: [],
            t,
          })!
        }
        startedAtMs={pendingLaunch.startedAtMs}
        error={pendingLaunch.error}
        sidebarCollapsed={sidebarCollapsed}
        isMac={isMac}
        onToggleSidebar={onToggleSidebar}
        onRetry={herdrLaunch.retryLaunch}
        onDismiss={herdrLaunch.dismissLaunch}
      />
    )
  }

  if (activeAgent) {
    const hint =
      herdrLaunch.launchHint?.address === activeAgent.address
        ? herdrLaunch.launchHint
        : null
    return (
      <HerdrChatView
        terminal={activeAgent}
        snapshot={herdrSnapshot}
        herdrAppAvailable={herdrSnapshot.herdrAppAvailable}
        onSelectTerminal={onSelectTerminal}
        onResumeTerminal={onResumeTerminal}
        onNewAgent={onNewAgent}
        sidebarCollapsed={sidebarCollapsed}
        isMac={isMac}
        onToggleSidebar={onToggleSidebar}
        initialViewMode={hint?.initialViewMode ?? 'chat'}
        initialDrawer={hint?.initialDrawer ?? null}
        initialNotice={hint?.initialNotice ?? null}
        initialPendingMessage={hint?.initialPendingMessage ?? null}
        initialFind={
          hint?.initialFindQuery && hint.initialFindSeq
            ? {
                query: hint.initialFindQuery,
                seq: hint.initialFindSeq,
                ...(hint.initialFindAnchor
                  ? { anchor: hint.initialFindAnchor }
                  : {}),
              }
            : null
        }
        autoFocusComposer={hint?.autoFocusComposer ?? false}
        startupLaunch={herdrLaunch.startup}
        onStartupComplete={herdrLaunch.clearStartup}
        onRemoved={handleAgentRemoved}
      />
    )
  }

  return (
    <div className={fallbackClassName} aria-busy={!herdrReady}>
      {headerBar}
    </div>
  )
}
