/**
 * Thin Herdr-specific adapter around `useSessionArtifacts` keeping `herdr-chat-view.tsx`
 * compact and below its 760-line ceiling.
 */

import {
  type Dispatch,
  type RefObject,
  type SetStateAction,
  useCallback,
  useMemo,
} from 'react'
import type { ComposerAttachment, Message } from '../../shared/bridge.ts'
import { composerDraft } from '../components/composer-drafts.ts'
import type { HerdrDrawerController } from '../herdr/herdr-drawer-terminal-tabs.tsx'
import {
  type SessionArtifactsState,
  useSessionArtifacts,
} from './use-session-artifacts.ts'

export function useHerdrSessionArtifacts({
  address,
  cwd,
  messages,
  isLive,
  isGuiChat,
  drawerCtrl,
  activeAddressRef,
  handleSend,
  setComposerFocusSignal,
}: {
  address: string
  cwd: string
  messages: readonly Message[]
  isLive: boolean
  isGuiChat: boolean
  drawerCtrl: Pick<
    HerdrDrawerController,
    'effectiveDrawer' | 'openDrawer' | 'closeDrawer' | 'setViewMode'
  >
  activeAddressRef: RefObject<string>
  handleSend: (
    text: string,
    attachments: ComposerAttachment[] | undefined,
    isCurrent: () => boolean,
  ) => Promise<boolean>
  setComposerFocusSignal: Dispatch<SetStateAction<number>>
}): SessionArtifactsState {
  const workspaceTarget = useMemo(
    () => ({ kind: 'herdr' as const, address }),
    [address],
  )
  const openArtifactsDrawer = useCallback(
    () => drawerCtrl.openDrawer('artifacts'),
    [drawerCtrl.openDrawer],
  )

  const handleFeedback = useCallback(
    async (text: string, mode: 'send' | 'draft' = 'send') => {
      if (mode === 'send' && isLive && isGuiChat) {
        drawerCtrl.setViewMode('chat')
        await handleSend(
          text,
          undefined,
          () => activeAddressRef.current === address,
        )
        return
      }
      const draft = composerDraft(`herdr:${address}`)
      const existing = draft.text
      draft.write(existing ? `${existing}\n\n${text}` : text)
      drawerCtrl.setViewMode('chat')
      setComposerFocusSignal((n) => n + 1)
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

  return useSessionArtifacts({
    scope: `herdr:${address}`,
    messages,
    workspaceTarget,
    workspaceCwd: cwd,
    panelOpen: drawerCtrl.effectiveDrawer === 'artifacts',
    onOpenPanel: openArtifactsDrawer,
    onClosePanel: drawerCtrl.closeDrawer,
    onSendFeedback: handleFeedback,
  })
}
