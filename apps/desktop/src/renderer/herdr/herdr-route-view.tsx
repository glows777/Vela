/**
 * Route view for an active Herdr agent route (`view.name === 'agent'`):
 * renders `<HerdrLaunchingView />` while a newly requested launch is opening or
 * failed, `<HerdrChatView />` once the live terminal exists, or a loading shell
 * while the initial Herdr snapshot is still connecting.
 */

import { type ReactNode, useCallback, useEffect } from 'react'
import type { HerdrSnapshot, HerdrTerminal } from '../../shared/herdr.ts'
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
            ? { query: hint.initialFindQuery, seq: hint.initialFindSeq }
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
