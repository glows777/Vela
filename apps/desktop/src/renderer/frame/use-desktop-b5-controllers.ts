/**
 * Frame-level controllers for Slice B5:
 * - Live `reducedMotion` DOM sync (`html[data-reduced-motion="true"]`)
 * - `Cmd+Shift+S` Mark Done & Jump Next across Herdr attention queues
 * - `Cmd+N` 1-keystroke default-engine direct launch vs Fast Keyboard Launcher
 */

import { useCallback, useEffect } from 'react'
import type { DesktopPreferences, SettingsState } from '../../shared/bridge.ts'
import type { HerdrSettings, HerdrTerminal } from '../../shared/herdr.ts'
import { type DesktopSnapshot, savePreferences } from '../desktop-store.ts'
import { resolveDefaultDirectLaunchRequest } from '../herdr/fast-agent-launcher-model.ts'
import {
  refreshHerdrSettings,
  updateHerdrSettings,
  useHerdrSettings,
} from '../herdr/herdr-settings-store.ts'
import {
  findAdjacentLiveAgent,
  findNextAttentionAfterDone,
  findNextAttentionAgent,
} from '../herdr/herdr-sidebar-sort.ts'
import { getHerdrBridge, getHerdrSnapshot } from '../herdr/herdr-store.ts'
import type { HerdrLaunchRequest } from '../herdr/use-herdr-launch.ts'
import {
  findPreviousWorktreeAgent,
  recordVisitedWorktreeTerminal,
} from '../herdr/worktree-history.ts'
import { useI18n } from '../i18n.tsx'
import { showNotice } from '../ui/undo-bar.tsx'

export function useDesktopB5Controllers({
  snapshot,
  activeAgent,
  openAgent,
  startHerdrLaunch,
  openFastAgentLauncher,
}: {
  snapshot: DesktopSnapshot
  activeAgent?: HerdrTerminal
  openAgent: (address: string) => void
  startHerdrLaunch: (request: HerdrLaunchRequest) => void
  openFastAgentLauncher: () => void
}) {
  const { t } = useI18n()
  const herdrSettings = useHerdrSettings()
  const reducedMotion = snapshot.settings?.reducedMotion === true

  useEffect(() => {
    void refreshHerdrSettings()
  }, [])

  useEffect(() => {
    if (typeof document === 'undefined') return
    if (reducedMotion) {
      document.documentElement.dataset.reducedMotion = 'true'
    } else {
      delete document.documentElement.dataset.reducedMotion
    }
  }, [reducedMotion])

  useEffect(() => {
    recordVisitedWorktreeTerminal(activeAgent)
  }, [activeAgent])

  const updateInlinePreferences = useCallback(
    (patch: Partial<DesktopPreferences>) => {
      void savePreferences(patch).catch(() => {})
    },
    [],
  )

  const updateInlineHerdrSettings = useCallback(
    (patch: Partial<HerdrSettings>) => {
      void updateHerdrSettings(patch).catch(() => {})
    },
    [],
  )

  const openHerdrQuickOrDirect = useCallback(() => {
    const herdrSnap = getHerdrSnapshot()
    const direct = resolveDefaultDirectLaunchRequest({
      snapshot: herdrSnap,
      defaultAgent: herdrSettings.defaultAgent,
      activeAgentAddress: activeAgent?.address,
      bypassPermissions: herdrSettings.bypassPermissionsByDefault,
      t,
    })
    if (direct) {
      startHerdrLaunch(direct)
      return
    }
    openFastAgentLauncher()
  }, [
    herdrSettings.defaultAgent,
    herdrSettings.bypassPermissionsByDefault,
    activeAgent?.address,
    t,
    startHerdrLaunch,
    openFastAgentLauncher,
  ])

  const markDoneAndJumpNext = useCallback(() => {
    const currentAddr = activeAgent?.address
    if (currentAddr) {
      void getHerdrBridge()
        ?.markSeen(currentAddr, true)
        .catch(() => {})
    }
    const herdrSnap = getHerdrSnapshot()
    const nextHerdr = findNextAttentionAfterDone(herdrSnap, currentAddr)
    if (nextHerdr) {
      openAgent(nextHerdr)
      if (currentAddr) {
        showNotice({ message: t('nav.markDone.jumpedNext') })
      }
      return
    }
    showNotice({
      message: currentAddr
        ? t('nav.markDone.allCaughtUp')
        : t('nav.markDone.noneRemaining'),
    })
  }, [activeAgent?.address, openAgent, t])

  const jumpNextAttentionAgent = useCallback(() => {
    const next = findNextAttentionAgent(
      getHerdrSnapshot(),
      activeAgent?.address,
    )
    if (!next) return false
    openAgent(next)
    return true
  }, [activeAgent?.address, openAgent])

  const jumpAdjacentAgent = useCallback(
    (delta: 1 | -1) => {
      const next = findAdjacentLiveAgent(
        getHerdrSnapshot(),
        activeAgent?.address,
        delta,
      )
      if (next) openAgent(next)
    },
    [activeAgent?.address, openAgent],
  )

  const switchPreviousWorktree = useCallback(() => {
    const prevAddr = findPreviousWorktreeAgent(
      getHerdrSnapshot(),
      activeAgent?.address,
    )
    if (prevAddr) {
      openAgent(prevAddr)
      return
    }
    showNotice({ message: t('nav.worktree.noPreviousWorktree') })
  }, [activeAgent?.address, openAgent, t])

  return {
    reducedMotion,
    herdrSettings,
    updateInlinePreferences,
    updateInlineHerdrSettings,
    openHerdrQuickOrDirect,
    markDoneAndJumpNext,
    jumpNextAttentionAgent,
    jumpAdjacentAgent,
    switchPreviousWorktree,
    settingsForPalette: snapshot.settings as SettingsState | undefined,
  }
}
