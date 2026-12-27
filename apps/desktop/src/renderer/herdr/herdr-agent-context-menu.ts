/**
 * Shared context-menu execution helper for Herdr agent and terminal sidebar rows,
 * handling `Open PR`, `Fix CI`, `Archive` / `Close` worktree cleanup previews,
 * pin/mute/unread/rename, and `Open in Herdr`.
 */

import type { HerdrSnapshot, HerdrTerminal } from '../../shared/herdr.ts'
import type { HerdrWorktreePrInfo } from '../../shared/herdr-worktree.ts'
import type { TranslateFn } from '../../shared/i18n/index.ts'
import {
  composerDraft,
  hasComposerDraft,
} from '../components/composer-drafts.ts'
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
import { buildHerdrAgentContextMenuItems } from './herdr-space-menu.tsx'
import { getHerdrBridge } from './herdr-store.ts'
import { isSettledAgentRow } from './sidebar-agent-row.tsx'
import {
  buildFixCiPrompt,
  isSafeHttpUrl,
} from './use-sidebar-worktree-status.ts'
import type { WorktreeCleanupRequest } from './worktree-cleanup-dialog.tsx'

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
    herdrAppAvailable: snapshot.herdrAppAvailable,
    pinned,
    isMuted,
    canMarkUnread: terminal.turn > 0,
    canArchive: isSettledAgentRow(item) && Boolean(bridge.archiveTerminal),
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
