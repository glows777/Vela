/**
 * Shared context-menu execution helper for Herdr agent and terminal sidebar rows,
 * handling `Open PR`, `Fix CI`, `Archive` / `Close` worktree cleanup previews,
 * pin/mute/unread/rename, and `Open in Herdr`.
 */

import type { ContextMenuItem } from '../../shared/bridge.ts'
import type { HerdrSnapshot, HerdrTerminal } from '../../shared/herdr.ts'
import type { HerdrWorktreePrInfo } from '../../shared/herdr-worktree.ts'
import { createTranslator, type TranslateFn } from '../../shared/i18n/index.ts'
import { isBridgeTerminalAddress } from '../../shared/remote-hosts.ts'
import {
  composerDraft,
  hasComposerDraft,
} from '../components/composer-drafts.ts'
import { getLocaleState } from '../i18n.tsx'
import { vela } from '../vela.ts'
import {
  getHerdrSettingsSnapshot,
  toggleMutedEntry,
  updateHerdrSettings,
} from './herdr-settings-store.ts'
import {
  type HerdrSidebarItem,
  herdrDependentChildCount,
  herdrDisplayTitle,
} from './herdr-sidebar-model.ts'
import { getHerdrBridge } from './herdr-store.ts'
import {
  buildFixCiPrompt,
  isSafeHttpUrl,
} from './use-sidebar-worktree-status.ts'

function isSettledAgentItem(item: HerdrSidebarItem): boolean {
  return (
    item.kind === 'agent' && item.tone !== 'running' && item.tone !== 'waiting'
  )
}

import type { WorktreeCleanupRequest } from './worktree-cleanup-dialog.tsx'

export function buildHerdrAgentContextMenuItems({
  herdrAppAvailable,
  pinned,
  isMuted,
  canMarkUnread,
  canRestart = false,
  canArchive = false,
  canMoveToProject = false,
  pr = null,
  canFixCi = false,
  t = createTranslator(getLocaleState().locale),
}: {
  herdrAppAvailable: boolean
  pinned: boolean
  isMuted: boolean
  canMarkUnread: boolean
  canRestart?: boolean
  canArchive?: boolean
  canMoveToProject?: boolean
  pr?: HerdrWorktreePrInfo | null
  canFixCi?: boolean
  t?: TranslateFn
}): ContextMenuItem[] {
  const hasOpenablePr = Boolean(pr && isSafeHttpUrl(pr.url))
  const prItems: ContextMenuItem[] = pr
    ? [
        ...(hasOpenablePr
          ? [
              {
                id: 'open-pr',
                label: t('herdr.sidebar.menu.openPr', { number: pr.number }),
              },
            ]
          : []),
        ...(canFixCi
          ? [{ id: 'fix-ci', label: t('herdr.sidebar.menu.fixCi') }]
          : []),
      ]
    : []

  return [
    ...(herdrAppAvailable
      ? [{ id: 'open-herdr', label: t('herdr.sidebar.menu.openHerdr') }]
      : []),
    ...(canMoveToProject
      ? [
          {
            id: 'move-to-project',
            label: t('herdr.sidebar.menu.moveToProject'),
          },
        ]
      : []),
    ...(prItems.length > 0 ? [...prItems, { type: 'separator' as const }] : []),
    { id: 'rename', label: t('herdr.sidebar.menu.rename') },
    {
      id: 'pin',
      label: pinned
        ? t('herdr.sidebar.menu.unpin')
        : t('herdr.sidebar.menu.pin'),
    },
    {
      id: 'mute',
      label: isMuted
        ? t('herdr.sidebar.menu.unmute')
        : t('herdr.sidebar.menu.mute'),
    },
    {
      id: 'mark-unread',
      label: t('herdr.sidebar.menu.markUnread'),
      enabled: canMarkUnread,
    },
    { type: 'separator' },
    { id: 'copy-address', label: t('herdr.sidebar.menu.copyAddress') },
    { id: 'interrupt', label: t('herdr.sidebar.menu.interrupt') },
    ...(canRestart
      ? [{ id: 'restart-agent', label: t('herdr.sidebar.menu.restartAgent') }]
      : []),
    { type: 'separator' },
    ...(canArchive
      ? [{ id: 'archive', label: t('herdr.sidebar.menu.archive') }]
      : []),
    { id: 'kill', label: t('herdr.sidebar.menu.kill') },
  ]
}

export async function runHerdrAgentContextMenu({
  item,
  trigger,
  snapshot,
  pr,
  t,
  popover,
  onSelectAgent,
  onRename,
  onMoveToProject,
  onRequestCleanup,
  onRunAction,
}: {
  item: HerdrSidebarItem
  trigger: HTMLButtonElement
  snapshot: HerdrSnapshot
  pr: HerdrWorktreePrInfo | null
  t: TranslateFn
  popover?: { close: () => void; fallback: HTMLButtonElement | null }
  onSelectAgent: (address: string) => void
  onRename: (terminal: HerdrTerminal) => void
  onMoveToProject?: (terminal: HerdrTerminal, title: string) => void
  onRequestCleanup: (request: WorktreeCleanupRequest) => Promise<void>
  onRunAction: (fn: () => Promise<unknown>) => Promise<void>
}): Promise<void> {
  const bridge = getHerdrBridge()
  if (!bridge) return
  const { terminal, pinned } = item
  const addr = terminal.address
  const isMuted = getHerdrSettingsSnapshot().mutedTerminals.includes(addr)
  const items = buildHerdrAgentContextMenuItems({
    herdrAppAvailable:
      snapshot.herdrAppAvailable && !isBridgeTerminalAddress(addr),
    pinned,
    isMuted,
    canMarkUnread: terminal.turn > 0,
    canRestart:
      item.kind === 'agent' &&
      terminal.state === 'live' &&
      typeof bridge.restartTerminal === 'function',
    canArchive: isSettledAgentItem(item) && Boolean(bridge.archiveTerminal),
    canMoveToProject: Boolean(onMoveToProject) && item.kind === 'agent',
    pr,
    canFixCi: item.kind === 'agent' && terminal.state === 'live',
    t,
  })
  const action = await vela.showContextMenu(items)
  if (!action) return
  if (
    action === 'open-herdr' ||
    action === 'move-to-project' ||
    action === 'open-pr' ||
    action === 'fix-ci' ||
    action === 'rename' ||
    action === 'restart-agent' ||
    action === 'archive' ||
    action === 'kill'
  ) {
    popover?.close()
  }

  await onRunAction(async () => {
    if (action === 'open-herdr') {
      await bridge.openInHerdr(addr)
    } else if (action === 'move-to-project' && onMoveToProject) {
      onMoveToProject(terminal, herdrDisplayTitle(terminal, snapshot))
    } else if (action === 'open-pr' && pr && isSafeHttpUrl(pr.url)) {
      await vela.openMessageLink(pr.url)
    } else if (action === 'fix-ci' && pr) {
      const prompt = buildFixCiPrompt(pr, t)
      const state = terminal.status?.state
      const canDirectSend =
        terminal.state === 'live' &&
        state !== 'working' &&
        state !== 'blocked' &&
        !hasComposerDraft(`herdr:${addr}`)
      onSelectAgent(addr)
      const writePromptToDraft = () => {
        const draft = composerDraft(`herdr:${addr}`)
        const existing = draft.text.trim()
        draft.write(existing ? `${existing}\n\n${prompt}` : prompt)
      }
      if (canDirectSend) {
        try {
          await bridge.send(addr, prompt)
        } catch {
          writePromptToDraft()
        }
      } else {
        writePromptToDraft()
      }
    } else if (action === 'rename') {
      onRename(terminal)
    } else if (action === 'pin') {
      await bridge.setPinned(addr, !pinned)
    } else if (action === 'mute') {
      const latest = getHerdrSettingsSnapshot()
      await updateHerdrSettings({
        mutedTerminals: toggleMutedEntry(latest.mutedTerminals, addr),
      })
    } else if (action === 'mark-unread' && terminal.turn > 0) {
      await bridge.markUnread(addr)
    } else if (action === 'copy-address') {
      await vela.copyMessageCode(addr)
    } else if (action === 'interrupt') {
      await bridge.interrupt(addr)
    } else if (action === 'restart-agent' && bridge.restartTerminal) {
      const restarted = await bridge.restartTerminal(addr)
      if (!restarted.ok) throw new Error(restarted.message)
      onSelectAgent(restarted.terminal.address)
    } else if (action === 'archive' && bridge.archiveTerminal) {
      await onRequestCleanup({
        action: 'archive',
        terminal,
        title: herdrDisplayTitle(terminal, snapshot),
        trigger: popover?.fallback ?? trigger,
      })
    } else if (action === 'kill') {
      await onRequestCleanup({
        action: 'kill',
        terminal,
        title: herdrDisplayTitle(terminal, snapshot),
        dependentChildCount: herdrDependentChildCount(snapshot, addr),
        trigger: popover?.fallback ?? trigger,
      })
    }
  })
}
