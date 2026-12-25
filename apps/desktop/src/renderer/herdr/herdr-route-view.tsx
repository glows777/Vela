/**
 * Route view for an active Herdr agent route (`view.name === 'agent'`):
 * renders `<HerdrLaunchingView />` while a newly requested launch is opening or
 * failed, `<HerdrChatView />` once the live terminal exists, or a loading shell
 * while the initial Herdr snapshot is still connecting.
 */

import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import type { HerdrSnapshot, HerdrTerminal } from '../../shared/herdr.ts'
import { CHAT_MISS_GRACE_MS } from '../../shared/herdr-ops.ts'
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
  const [held, setHeld] = useState<HerdrTerminal | undefined>(liveTerminal)
  const heldRef = useRef<HerdrTerminal | undefined>(liveTerminal)
  const removedRef = useRef<string | null>(null)

  if (liveTerminal && liveTerminal.address === address) {
    removedRef.current = null
    if (heldRef.current !== liveTerminal) {
      heldRef.current = liveTerminal
      setHeld(liveTerminal)
    }
  } else if (
    !address ||
    (heldRef.current && heldRef.current.address !== address)
  ) {
    heldRef.current = undefined
    if (held !== undefined) setHeld(undefined)
  }

  useEffect(() => {
    if (!address || liveTerminal) return
    if (removedRef.current === address) {
      heldRef.current = undefined
      setHeld(undefined)
      return
    }
    if (!heldRef.current || heldRef.current.address !== address) return
    const timer = setTimeout(() => {
      if (heldRef.current?.address === address) {
        heldRef.current = undefined
        setHeld(undefined)
      }
    }, graceMs)
    return () => clearTimeout(timer)
  }, [address, liveTerminal, graceMs])

  const markRemoved = useCallback((removedAddress: string) => {
    removedRef.current = removedAddress
    if (heldRef.current?.address === removedAddress) {
      heldRef.current = undefined
      setHeld(undefined)
    }
  }, [])

  const effective =
    liveTerminal ??
    (address &&
    held &&
    held.address === address &&
    removedRef.current !== address
      ? held
      : undefined)
  return { terminal: effective, markRemoved }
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
